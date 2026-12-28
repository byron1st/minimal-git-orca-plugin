import type { PanelHost } from "../host/types";
import { useRefresh } from "../state/refresh";
import { useRepository } from "../state/repository";
import { useViewSettings } from "../state/viewSettings";
import { RepoBar } from "./Header";
import Loading from "./Loading";
import { Failure, NoRepository } from "./Notice";
import RepositoryView from "./RepositoryView";

export default function App({ host }: { host: PanelHost }) {
  const { view, loadMore, check, retry } = useRepository(host);
  const [settings, toggleSetting] = useViewSettings(host);
  const refresh = useRefresh(host, check);

  switch (view.kind) {
    case "none":
      return <NoRepository />;
    case "loading":
      return (
        <>
          <RepoBar repo={view.repo} />
          <Loading />
        </>
      );
    case "failed":
      // Git explains why a folder is no repository. Without that, the worker never got as far as asking Git.
      if (view.error.code === "not_a_repo" && view.error.detail) return <NoRepository />;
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
        />
      );
    default: {
      const _exhaustive: never = view;
      return _exhaustive;
    }
  }
}
