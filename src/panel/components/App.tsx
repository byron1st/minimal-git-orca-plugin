import { useState } from "react";
import type { PanelHost } from "../host/types";
import { createMessages } from "../state/messages";
import { useRefresh } from "../state/refresh";
import { useRepository } from "../state/repository";
import { useViewSettings } from "../state/viewSettings";
import { RepoBar } from "./Header";
import Loading from "./Loading";
import { Failure, NoRepository, NoWorkspace } from "./Notice";
import RepositoryView from "./RepositoryView";

export default function App({ host }: { host: PanelHost }) {
  const { view, loadMore, check, retry } = useRepository(host);
  const [settings, toggleSetting] = useViewSettings(host);
  const refresh = useRefresh(host, check);
  /** What is typed for the next commit stays when another repository is shown, or none. */
  const [messageOf] = useState(createMessages);

  switch (view.kind) {
    case "none":
      return <NoWorkspace />;
    case "loading":
      return (
        <>
          <RepoBar repo={view.repo} />
          <Loading />
        </>
      );
    case "failed":
      if (view.error.code === "not_a_repo") return <NoRepository />;
      return (
        <>
          <div className="divided">
            <RepoBar repo={view.repo} />
          </div>
          <Failure error={view.error} host={view.repo.host} onRetry={retry} />
        </>
      );
    case "ready":
      return (
        <RepositoryView
          key={view.repo.key}
          host={host}
          view={view}
          settings={settings}
          onToggleSetting={toggleSetting}
          refresh={refresh}
          loadMore={loadMore}
          check={check}
          message={messageOf(`${view.repo.key}\n${view.repo.worktreePath}`)}
        />
      );
    default: {
      const _exhaustive: never = view;
      return _exhaustive;
    }
  }
}
