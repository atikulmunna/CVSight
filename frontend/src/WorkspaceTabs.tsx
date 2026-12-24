import { Link } from "./Link";
import { workspacePath } from "./projects/paths";
import { WORKSPACE_LABELS, type Workspace } from "./workspace";

type WorkspaceTabsProps = {
  workspaces: readonly Workspace[];
  active: Workspace;
  // Outside a project the workspaces share one address, so the tabs are plain buttons.
  datasetId?: string;
  imageId: string | null;
  onChange: (workspace: Workspace) => void;
};

export function WorkspaceTabs({
  workspaces,
  active,
  datasetId,
  imageId,
  onChange,
}: WorkspaceTabsProps) {
  return workspaces.map((workspace) => {
    const label = WORKSPACE_LABELS[workspace];
    const isActive = workspace === active;
    return datasetId ? (
      <Link
        key={workspace}
        className={isActive ? "button-link is-active" : "button-link"}
        aria-current={isActive ? "page" : undefined}
        href={workspacePath(datasetId, imageId, workspace)}
        onFollow={() => onChange(workspace)}
      >
        {label}
      </Link>
    ) : (
      <button
        key={workspace}
        type="button"
        className={isActive ? "is-active" : ""}
        onClick={() => onChange(workspace)}
      >
        {label}
      </button>
    );
  });
}
