import { useEffect, useState, type ReactNode } from "react";

import App from "../App";
import type { AuthSession } from "../auth/api";
import { JobsPage } from "../jobs/JobsPage";
import { workspaceAllowed, type Workspace } from "../workspace";
import { JOBS_PATH, NEW_PROJECT_PATH } from "./paths";
import { ProjectImagesPage } from "./ProjectImagesPage";
import { ProjectModelsPage } from "./ProjectModelsPage";
import { ProjectOverviewPage } from "./ProjectOverviewPage";
import { ProjectVersionsPage } from "./ProjectVersionsPage";
import { ProjectWorkspacePage } from "./ProjectWorkspacePage";
import { ProjectsPage } from "./ProjectsPage";

type ProjectRouterProps = {
  currentUser: AuthSession;
  onLogout: () => Promise<void>;
};

export function ProjectRouter({ currentUser, onLogout }: ProjectRouterProps) {
  const [locationKey, setLocationKey] = useState(() => window.location.href);

  useEffect(() => {
    const updateLocation = () => setLocationKey(window.location.href);
    window.addEventListener("popstate", updateLocation);
    return () => window.removeEventListener("popstate", updateLocation);
  }, []);

  const location = new URL(locationKey);
  const parameters = location.searchParams;
  if (["image", "version", "fixture", "benchmark"].some((key) => parameters.has(key))) {
    return <App currentUser={currentUser} onLogout={onLogout} />;
  }

  const ownerPage = ownerPageFor(location.pathname, { currentUser, onLogout });
  if (ownerPage) {
    return ownerPage;
  }

  const creating =
    currentUser.role === "owner" &&
    location.pathname === NEW_PROJECT_PATH;
  const projectId = projectIdFromPath(location.pathname);
  const imagesProjectId = projectImagesIdFromPath(location.pathname);
  const versionsProjectId = projectVersionsIdFromPath(location.pathname);
  const modelsProjectId = projectModelsIdFromPath(location.pathname);
  const workspaceRoute = projectWorkspaceFromPath(location.pathname);

  if (workspaceRoute && workspaceAllowed(currentUser.role, workspaceRoute.workspace)) {
    return (
      <ProjectWorkspacePage
        projectId={workspaceRoute.projectId}
        imageId={workspaceRoute.imageId}
        workspace={workspaceRoute.workspace}
        currentUser={currentUser}
        onLogout={onLogout}
      />
    );
  }

  // Any project-scoped route the role cannot open falls back to the overview.
  const overviewProjectId =
    workspaceRoute?.projectId ?? versionsProjectId ?? modelsProjectId ?? projectId;

  if (imagesProjectId) {
    return (
      <ProjectImagesPage
        projectId={imagesProjectId}
        currentUser={currentUser}
        onLogout={onLogout}
      />
    );
  }

  if (overviewProjectId) {
    return (
      <ProjectOverviewPage
        key={overviewProjectId}
        projectId={overviewProjectId}
        currentUser={currentUser}
        onLogout={onLogout}
      />
    );
  }

  return (
    <ProjectsPage
      currentUser={currentUser}
      creating={creating}
      onLogout={onLogout}
    />
  );
}

function ownerPageFor(pathname: string, session: ProjectRouterProps): ReactNode {
  if (session.currentUser.role !== "owner") {
    return null;
  }
  if (pathname === JOBS_PATH) {
    return <JobsPage {...session} />;
  }
  const versionsProjectId = projectVersionsIdFromPath(pathname);
  if (versionsProjectId) {
    return (
      <ProjectVersionsPage key={versionsProjectId} projectId={versionsProjectId} {...session} />
    );
  }
  const modelsProjectId = projectModelsIdFromPath(pathname);
  if (modelsProjectId) {
    return <ProjectModelsPage key={modelsProjectId} projectId={modelsProjectId} {...session} />;
  }
  return null;
}

type ProjectWorkspaceRoute = {
  projectId: string;
  imageId: string | null;
  workspace: Workspace;
};

function projectWorkspaceFromPath(pathname: string): ProjectWorkspaceRoute | null {
  const annotationMatch = /^\/projects\/([^/]+)\/annotate\/([^/]+)(?:\/(assign|propagate))?$/.exec(pathname);
  if (annotationMatch) {
    const projectId = validProjectId(annotationMatch[1]!);
    const imageId = validProjectId(annotationMatch[2]!);
    if (!projectId || !imageId) {
      return null;
    }
    return {
      projectId,
      imageId,
      workspace: (annotationMatch[3] as Workspace | undefined) ?? "verify",
    };
  }

  const projectMatch = /^\/projects\/([^/]+)\/(review|catalog|analytics)$/.exec(pathname);
  if (!projectMatch) {
    return null;
  }
  const projectId = validProjectId(projectMatch[1]!);
  return projectId
    ? { projectId, imageId: null, workspace: projectMatch[2] as Workspace }
    : null;
}

function projectImagesIdFromPath(pathname: string): string | null {
  const match = /^\/projects\/([^/]+)\/images$/.exec(pathname);
  return match ? validProjectId(match[1]!) : null;
}

function projectModelsIdFromPath(pathname: string): string | null {
  const match = /^\/projects\/([^/]+)\/models$/.exec(pathname);
  return match ? validProjectId(match[1]!) : null;
}

function projectVersionsIdFromPath(pathname: string): string | null {
  const match = /^\/projects\/([^/]+)\/versions$/.exec(pathname);
  return match ? validProjectId(match[1]!) : null;
}

function projectIdFromPath(pathname: string): string | null {
  const match = /^\/projects\/([^/]+)$/.exec(pathname);
  if (!match) {
    return null;
  }
  return validProjectId(match[1]!);
}

function validProjectId(value: string): string | null {
  let projectId: string;
  try {
    projectId = decodeURIComponent(value);
  } catch {
    return null;
  }
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(projectId)
    ? projectId
    : null;
}
