import type { Workspace } from "../workspace";

export const PROJECTS_PATH = "/projects";
export const NEW_PROJECT_PATH = "/projects/new";
export const JOBS_PATH = "/jobs";

export type ProjectPage =
  | "overview"
  | "images"
  | "review"
  | "versions"
  | "models"
  | "catalog"
  | "analytics";

export function projectPath(projectId: string, page: ProjectPage = "overview"): string {
  const project = `${PROJECTS_PATH}/${encodeURIComponent(projectId)}`;
  return page === "overview" ? project : `${project}/${page}`;
}

// The workspaces that need a photo lead to the project's images until one is chosen.
export function workspacePath(
  projectId: string,
  imageId: string | null,
  workspace: Workspace,
): string {
  if (workspace === "review" || workspace === "catalog" || workspace === "analytics") {
    return projectPath(projectId, workspace);
  }
  if (!imageId) {
    return projectPath(projectId, "images");
  }
  const photo = `${projectPath(projectId)}/annotate/${encodeURIComponent(imageId)}`;
  return workspace === "verify" ? photo : `${photo}/${workspace}`;
}
