import { age } from "./time";

/** How long ago something was made, with the date as a tooltip. Both times are in Unix seconds. */
export default function Age({ at, now, className }: { at: number; now: number; className?: string }) {
  const date = new Date(at * 1000);
  // Git takes years that a `Date` cannot hold, and those have no ISO form.
  const isDate = !Number.isNaN(date.getTime());
  return (
    <time
      className={className}
      dateTime={isDate ? date.toISOString() : undefined}
      title={isDate ? date.toLocaleString("en-GB") : undefined}
    >
      {age(at, now)}
    </time>
  );
}
