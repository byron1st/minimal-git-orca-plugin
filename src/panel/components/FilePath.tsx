/** A path whose folder gives way when there is little room. `before` is a text in front of it. */
export default function FilePath({ path, before = "" }: { path: string; before?: string }) {
  const nameStart = path.lastIndexOf("/") + 1;
  return (
    <span className="file-path mono" title={before + path}>
      <span className="file-folder ellipsis">{before + path.slice(0, nameStart)}</span>
      <span className="file-name ellipsis">{path.slice(nameStart)}</span>
    </span>
  );
}
