/** The widths of the placeholder lines, in percent. */
const ROWS = [
  [78, 30],
  [62, 24],
  [84, 40],
  [55, 28],
  [70, 22],
  [80, 34],
  [48, 26],
  [66, 30],
  [74, 20],
  [58, 32],
];

/** Stands in for the branch and the graph during the first read. */
export default function Loading() {
  return (
    <>
      <div className="loading-branch">
        <Bar width={50} />
        <Bar width={34} />
      </div>
      <main className="loading-rows" aria-label="Loading commits" aria-busy="true">
        {ROWS.map(([subject, author]) => (
          <div key={subject} className="loading-row">
            <span className="loading-dot" />
            <span className="loading-text">
              <Bar width={subject} />
              <Bar width={author} />
            </span>
          </div>
        ))}
      </main>
    </>
  );
}

function Bar({ width }: { width: number }) {
  return <span className="loading-bar" style={{ width: `${width}%` }} />;
}
