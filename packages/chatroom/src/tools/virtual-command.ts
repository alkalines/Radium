import { z } from "zod";

/** Accept only literal arguments. No shell, expansion, redirection or command chaining. */
export function commandArguments(command: string) {
  const words: string[] = [];
  const token = /(?:'[^']*'(?:\\''[^']*')*|"(?:[^"\\$`]|\\.)*"|[\w./:@+-]+)/y;
  const text = command.trim();
  for (let i = 0; i < text.length;) {
    token.lastIndex = i;
    const word = token.exec(text)?.[0];
    if (!word) throw new Error("Expected a literal radium command.");
    i += word.length;
    if (i < text.length && !/[ \t]/.test(text.charAt(i)))
      throw new Error("Expected a space between arguments.");
    while (i < text.length && /[ \t]/.test(text.charAt(i))) i++;
    if (word.startsWith("'")) words.push(word.slice(1, -1).replaceAll("'\\''", "'"));
    else if (word.startsWith('"')) words.push(z.string().parse(JSON.parse(word)));
    else words.push(word);
  }
  return words;
}

/** `--name value` pairs, each of `allowed` at most once. */
export function commandFlags(args: string[], allowed: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (!key || !allowed.includes(key) || flags.has(key) || value === undefined)
      throw new Error("Invalid radium arguments.");
    flags.set(key, value);
  }
  return flags;
}
