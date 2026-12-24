import type { AuthSession } from "../auth/api";
import { Link } from "../Link";
import type { ProjectSummary } from "./api";
import { projectPath, type ProjectPage } from "./paths";

type ProjectNavigationProps = {
  active: ProjectPage;
  currentUser: AuthSession;
  project: ProjectSummary;
};

export function ProjectNavigation({ active, currentUser, project }: ProjectNavigationProps) {
  const canReview = currentUser.role === "owner" || currentUser.role === "reviewer";
  const tab = (page: ProjectPage, label: string) => (
    <Link
      className={page === active ? "button-link is-active" : "button-link"}
      aria-current={page === active ? "page" : undefined}
      href={projectPath(project.id, page)}
    >
      {label}
    </Link>
  );

  return (
    <nav className="project-navigation" aria-label="Project">
      {tab("overview", "Overview")}
      {tab("images", "Images")}
      <button type="button" disabled title="Choose an image from the Images page">Annotate</button>
      {canReview &&
        (project.openVersionId ? (
          tab("review", "Review")
        ) : (
          <button type="button" disabled>Review</button>
        ))}
      {currentUser.role === "owner" && (
        <>
          {tab("versions", "Versions")}
          {tab("models", "Models")}
          {tab("analytics", "Analytics")}
        </>
      )}
    </nav>
  );
}
