import type { PanelHost } from "../host/types";
import { useRepository } from "../state/repository";
import { useViewSettings } from "../state/viewSettings";
import GraphView from "./GraphView";
import { BranchBar, RepoBar } from "./Header";
import Loading from "./Loading";
import { Failure, NoRepository, Notice } from "./Notice";
import StaleStrip from "./StaleStrip";
import ViewOptions from "./ViewOptions";

export default function App({ host }: { host: PanelHost }) {
  const { view, loadMore, check, retry } = useRepository(host);
  const [settings, toggleSetting] = useViewSettings(host);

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
    case "ready": {
      const { repo, state, graph, stale } = view;
      const isEmpty = graph.commits.length === 0;
      return (
        <>
          <div className={isEmpty ? "divided" : undefined}>
            <RepoBar repo={repo}>{!isEmpty && <ViewOptions settings={settings} onToggle={toggleSetting} />}</RepoBar>
          </div>
          {!isEmpty && <BranchBar state={state} />}
          {stale && <StaleStrip stale={stale} host={repo.host} onRetry={check} />}
          {isEmpty ? (
            <Notice
              icon="branch"
              title="No commits yet"
              text={`The graph starts with the first commit${state.head.kind === "unborn" ? ` on ${state.head.name}` : ""}.`}
            />
          ) : (
            <GraphView
              key={repo.key}
              graph={graph}
              state={state}
              settings={settings}
              stale={stale !== null}
              onNearEnd={loadMore}
            />
          )}
        </>
      );
    }
    default: {
      const _exhaustive: never = view;
      return _exhaustive;
    }
  }
}
