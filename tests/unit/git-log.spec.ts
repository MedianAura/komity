import 'reflect-metadata';
import { parseLog } from '../../src/services/git.js';

// Les mêmes séparateurs que `git log --pretty=format:%x1f...%x1e`. Écrits par
// code point : un caractère de contrôle littéral dans le fichier de test serait
// invisible à la relecture et rescapé par le premier outil qui le touche.
const FS = String.fromCodePoint(0x1f);
const RS = String.fromCodePoint(0x1e);

function record(fields: string[]): string {
  return fields.join(FS) + RS;
}

describe('parseLog', () => {
  it('sépare les enregistrements sans se laisser couper par les corps multi-lignes', () => {
    const stdout = [
      record(['abc123', 'feature(#1): un', 'ligne 1\nligne 2\n', 'feature(#1): un\n\nligne 1\nligne 2\n', 'Alice', '2026-08-27 13:20:00 +0200']),
      record(['def456', 'fix(#2): deux', '', 'fix(#2): deux\n', 'Bob', '2026-08-26 09:00:00 -0400']),
    ].join('\n');

    const commits = parseLog(stdout);

    expect(commits).toHaveLength(2);
    expect(commits[0]).toEqual({
      hash: 'abc123',
      subject: 'feature(#1): un',
      body: 'ligne 1\nligne 2\n',
      rawBody: 'feature(#1): un\n\nligne 1\nligne 2\n',
      authorName: 'Alice',
      authorDate: '2026-08-27 13:20:00 +0200',
    });
    expect(commits[1]?.hash).toBe('def456');
  });

  // Le saut de ligne que `--pretty=format:` insère entre deux enregistrements
  // tombe après notre terminateur : non retiré, il préfixe le hash suivant.
  it('mange le saut de ligne inter-enregistrements, CRLF compris', () => {
    const stdout = [record(['aaa', 's', 'b', 'r', 'A', 'd']), record(['bbb', 's', 'b', 'r', 'A', 'd'])].join('\r\n');

    expect(parseLog(stdout).map((commit) => commit.hash)).toEqual(['aaa', 'bbb']);
  });

  it("rend une liste vide quand git n'a rien à dire", () => {
    expect(parseLog('')).toEqual([]);
  });
});
