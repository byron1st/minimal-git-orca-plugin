import FilePath from "./FilePath";

type Props = {
  files: string[];
  /** There are more than those. */
  truncated?: boolean;
  label: string;
};

/** The files that a dialog is about. It can scroll, so the keyboard has to reach it. */
export default function FileList({ files, truncated, label }: Props) {
  return (
    <ul className="file-list" tabIndex={0} aria-label={label}>
      {files.map((file) => (
        <li key={file}>
          <FilePath path={file} />
        </li>
      ))}
      {truncated && <li className="muted">There are more.</li>}
    </ul>
  );
}
