import dedent from 'dedent';
import { execa, execaSync } from 'execa';
import { exec, spawn } from 'node:child_process';
import { registry } from 'tsyringe';
import { KomityError } from '../helpers/errors.js';
import { Logger } from '../helpers/logger.js';
import { getDebugger } from '../helpers/pino.js';

export const GitServiceToken = Symbol('GitService');

export interface GitLogEntry {
  authorDate: string;
  authorName: string;
  body: string;
  hash: string;
  rawBody: string;
  subject: string;
}

// Séparateurs de l'ASCII C0 : `git log` ne les échappe pas et aucun message de
// commit ne peut en contenir. Un `\n` ou un `|` comme délimiteur casserait dès
// que `%b` porte plusieurs lignes — ce qui est le cas normal ici.
const FIELD_SEPARATOR = String.fromCodePoint(0x1f);
const RECORD_SEPARATOR = String.fromCodePoint(0x1e);

// L'ordre dicte la destructuration dans `parseLog`.
const LOG_FIELDS = ['%H', '%s', '%b', '%B', '%an', '%ai'] as const;
const LOG_FORMAT = LOG_FIELDS.join('%x1f') + '%x1e';

// Hérité de l'appel `gitlog2` : une borne haute, pas une pagination. Un
// changelog qui déborde 10 000 commits depuis le dernier tag n'existe pas.
const LOG_LIMIT = 10_000;

@registry([{ token: GitServiceToken, useClass: GitService }])
export class GitService {
  public async isClean(): Promise<boolean> {
    return new Promise((resolve) => {
      const command = 'git diff --no-ext-diff --cached --name-only';
      getDebugger().info(command);

      exec(
        command,
        {
          maxBuffer: Infinity,
        },
        (error, stdout) => {
          if (error) {
            resolve(false);
            return false;
          }

          const output = stdout || '';
          resolve(output.trim().length === 0);
        },
      );
    });
  }

  public getBranch(): string | undefined {
    const command = 'git';

    // `branch --show-current` plutôt que le parsing de `git status` : pas de
    // dépendance à la locale de git, et une chaîne vide sur HEAD détaché.
    const parameters = ['branch', '--show-current'];
    getDebugger().info(`${command} ${parameters}`);

    try {
      const branch = execaSync(command, parameters).stdout.trim();
      return branch === '' ? undefined : branch;
    } catch {
      // Hors dépôt, ou git absent : la signature promet déjà l'optionalité.
      return undefined;
    }
  }

  /**
   * `json` détourne le résumé de git vers stderr. Hérité, il s'imprime sur le
   * stdout de komity devant la charge utile et casse le `JSON.parse` de
   * l'appelant — la même faute que les `Logger.success` réglés en #2, mais
   * commise par un sous-processus plutôt que par le logger. En mode texte
   * l'héritage reste : un utilisateur interactif doit voir git parler.
   */
  public async commit(commitMessage: string, options: { json?: boolean } = {}): Promise<boolean | string> {
    const command = 'git';
    const parameters = ['commit', '-m', dedent(commitMessage)];

    return new Promise((resolve, reject) => {
      // `pipe` plutôt que de passer `process.stderr` en descripteur : sous test
      // le stderr de komity est lui-même un tuyau, donc sans fd sous-jacent.
      const child = spawn(command, parameters, { stdio: ['inherit', options.json ? 'pipe' : 'inherit', 'inherit'] });

      child.stdout?.pipe(process.stderr);

      child.on('error', (error) => {
        reject(error.message);
      });

      child.on('exit', (code) => {
        if (code) {
          if (code === 128) {
            Logger.warn(`Git exited with code 128. Did you forget to run:
              git config --global user.email "you@example.com"
              git config --global user.name "Your Name"
            `);
          }

          reject(`git exited with error code ${code.toString()}`);
          return;
        }

        resolve(true);
      });
    });
  }

  /**
   * Rafraîchit les tags depuis les remotes. Séparé de `getLatestTag` : c'est le
   * seul appel réseau de `generate`, et le seul dont l'échec — hors ligne, remote
   * qui refuse l'authentification — ne doit pas faire échouer la commande. Les
   * tags locaux restent exploitables. Rend `false` plutôt que de lever, à
   * l'appelant de décider quoi en dire.
   */
  public fetchTags(): boolean {
    const command = 'git';
    const parameters = ['fetch', '--all', '--tags'];
    getDebugger().info(`${command} ${parameters}`);

    try {
      execaSync(command, parameters);
      return true;
    } catch (error: unknown) {
      getDebugger().info(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  public getLatestTag(): string | undefined {
    const command = 'git';

    // Pas de garde `exitCode !== 0` : `execaSync` lève avant qu'elle puisse
    // s'exécuter. On enveloppe donc, pour que `--json` rende un code stable au
    // lieu d'une pile Execa brute.
    let parameters = ['rev-list', '--exclude=alpha-*', '--tags', '--max-count=1'];
    getDebugger().info(`${command} ${parameters}`);
    const commit = this.run(parameters).replace('\n', '');

    // Dépôt sans aucun tag : `rev-list` sort vide en code 0. Ce n'est pas une
    // erreur, c'est un changelog qui part du premier commit.
    if (commit === '') {
      return undefined;
    }

    parameters = ['describe', '--tags', commit];
    getDebugger().info(`${command} ${parameters}`);
    const tag = this.run(parameters);

    return tag ? tag.toLowerCase().replace(/\n/, '') : undefined;
  }

  private run(parameters: string[]): string {
    try {
      return execaSync('git', parameters).stdout.toString();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new KomityError('git-command-failed', `git ${parameters.join(' ')} failed.`, { command: `git ${parameters.join(' ')}`, stderr: message });
    }
  }

  /**
   * `git log` en direct plutôt que `gitlog2`. Le paquet tirait douze dépendances
   * pour cet unique appel, dont `@lazy-spawn/stringify` — qui `require`
   * `crlf-normalize` sans le déclarer. Sous npm/yarn le hoisting plat masque la
   * dépendance fantôme ; sous pnpm sans hoisting, `generate` mourait sur un
   * `Cannot find module 'crlf-normalize'`. Rien dans le `package.json` de komity
   * ne peut réparer ça chez l'installeur : `pnpm.overrides` n'est lu que sur la
   * racine du projet, pas sur une dépendance publiée.
   */
  public async log(tag: string): Promise<GitLogEntry[]> {
    const parameters = ['log', `--max-count=${LOG_LIMIT.toString()}`, `--pretty=format:${LOG_FORMAT}`];

    if (tag) {
      // `--` termine la liste des révisions : sans lui, un tag homonyme d'un
      // fichier suivi rendrait la plage ambiguë et git refuserait.
      parameters.push(`${tag}..HEAD`, '--');
    }

    getDebugger().info(`git ${parameters.join(' ')}`);

    let stdout: string;
    try {
      ({ stdout } = await execa('git', parameters, { cwd: process.cwd() }));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new KomityError('git-command-failed', `git log failed.`, { command: `git ${parameters.join(' ')}`, stderr: message });
    }

    return parseLog(stdout);
  }
}

// Exportée pour le test : c'est la seule logique de `log` qui ne soit pas un
// passe-plat vers git, et celle qui casse en silence si le découpage dérape.
export function parseLog(stdout: string): GitLogEntry[] {
  return (
    stdout
      .split(RECORD_SEPARATOR)
      // `--pretty=format:` sépare les enregistrements par un saut de ligne, qui
      // suit donc notre propre terminateur et se retrouverait collé au hash.
      .map((record) => record.replace(/^\r?\n/, ''))
      .filter((record) => record !== '')
      .map((record) => {
        const [hash = '', subject = '', body = '', rawBody = '', authorName = '', authorDate = ''] = record.split(FIELD_SEPARATOR);
        return { authorDate, authorName, body, hash, rawBody, subject };
      })
  );
}
