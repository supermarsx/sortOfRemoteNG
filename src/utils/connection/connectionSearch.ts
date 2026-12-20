import type { Connection } from "../../types/connection/connection";

const RELATED_TERMS = [
  ["prod", "production", "live"],
  ["stage", "staging", "preprod", "preproduction"],
  ["dev", "development"],
  ["db", "database", "databases"],
  ["rdp", "remote desktop"],
  ["ssh", "secure shell"],
  ["vpn", "virtual private network"],
  ["k8s", "kubernetes"],
  ["vm", "virtual machine"],
  ["dc", "domain controller"],
  ["fw", "firewall"],
];

type SearchableConnection = Pick<
  Connection,
  "name" | "hostname" | "description" | "protocol" | "tags"
>;

function fold(value: string) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

function words(value: string) {
  return (
    value
      .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
      .match(/[\p{L}\p{N}]+/gu)
      ?.map(fold) ?? []
  );
}

function isCloseWord(term: string, word: string) {
  if (
    term.length < 4 ||
    term.length > 48 ||
    !/^\p{L}+$/u.test(term) ||
    !/^\p{L}+$/u.test(word)
  )
    return false;
  const limit = term.length >= 8 ? 2 : 1;
  if (Math.abs(term.length - word.length) > limit) return false;
  // Adjacent swaps count as one typo. Three rows retain the preceding pair.
  let older: number[] = [];
  let previous = Array.from({ length: word.length + 1 }, (_, index) => index);
  for (let i = 1; i <= term.length; i++) {
    const row = [i];
    for (let j = 1; j <= word.length; j++) {
      row[j] = Math.min(
        row[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + Number(term[i - 1] !== word[j - 1]),
      );
      if (
        i > 1 &&
        j > 1 &&
        term[i - 1] === word[j - 2] &&
        term[i - 2] === word[j - 1]
      ) {
        row[j] = Math.min(row[j], older[j - 2] + 1);
      }
    }
    if (Math.min(...row) > limit) return false;
    older = previous;
    previous = row;
  }
  return previous[word.length] <= limit;
}

export function connectionSearch(query: string) {
  const literal = fold(query.trim());
  if (!literal) return () => true;
  const terms = words(query);
  const isIpv6 =
    literal.split(":").length >= 3 && /^[\da-f:.]+(?:\/\d+)?$/u.test(literal);
  const needsLiteral =
    terms.length === 0 || /^[\d.:/]+$/.test(literal) || isIpv6;

  return (connection: SearchableConnection) => {
    const fields = [
      connection.name,
      connection.hostname,
      connection.description,
      connection.protocol,
      ...(connection.tags ?? []),
    ].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    if (fields.some((value) => fold(value).includes(literal))) return true;
    if (needsLiteral) return false;

    const fieldWords = fields.map(words);
    const tokens = new Set(fieldWords.flat());
    const originalWords = new Set(tokens);
    for (const token of originalWords) {
      const prefix = token.match(/^(\p{L}+)\d+$/u)?.[1];
      if (prefix) tokens.add(prefix);
    }
    const phrases = fieldWords.map((tokens) => ` ${tokens.join(" ")} `);
    for (const group of RELATED_TERMS) {
      if (
        group.some(
          (alias) =>
            tokens.has(alias) ||
            (alias.includes(" ") &&
              phrases.some((phrase) => phrase.includes(` ${alias} `))),
        )
      ) {
        for (const alias of group) {
          for (const token of alias.split(" ")) tokens.add(token);
        }
      }
    }

    const searchWords = [...tokens];
    return terms.every((term) =>
      searchWords.some(
        (token) => token.includes(term) || isCloseWord(term, token),
      ),
    );
  };
}
