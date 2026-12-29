import { matcherOf } from "../text";

/** `text` with `query` marked wherever it is in it. */
export default function Marked({ text, query }: { text: string; query: string }) {
  if (query === "") return text;
  // With a group in the pattern, `split` also returns what it splits at, in every second place.
  return text.split(matcherOf(query)).map((part, index) => (index % 2 === 1 ? <mark key={index}>{part}</mark> : part));
}
