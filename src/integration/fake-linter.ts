// A stand-in linter for integration tests: flags TODO (warning) and FIXME (error).
// Reads the file given as argv[2], or stdin when there is none.
import * as fs from 'node:fs';

const fileArg = process.argv[2];
const text = fs.readFileSync(fileArg ?? 0, 'utf8');

let findings = 0;
text.split(/\r?\n/).forEach((line, i) => {
  for (const [word, severity] of [['TODO', 'warning'], ['FIXME', 'error']]) {
    const col = line.indexOf(word);
    if (col >= 0) {
      findings++;
      console.log(`${fileArg ?? '-'}:${i + 1}:${col + 1}: ${severity}: ${word} found [${word.toLowerCase()}]`);
    }
  }
});
process.exit(findings > 0 ? 1 : 0); // like most linters: non-zero only when there are findings
