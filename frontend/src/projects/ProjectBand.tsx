import type { ReactNode } from "react";

import type { AuthSession } from "../auth/api";
import { counted } from "../counted";
import { Link } from "../Link";
import type { ProjectSummary } from "./api";
import { PROJECTS_PATH, type ProjectPage } from "./paths";
import { ProjectNavigation } from "./ProjectNavigation";

type ProjectBandProps = {
  project: ProjectSummary;
  currentUser: AuthSession;
  active: ProjectPage;
  status?: ReactNode;
  rail?: ShelfRailProps | null;
};

export function ProjectBand({
  project,
  currentUser,
  active,
  status,
  rail,
}: ProjectBandProps) {
  return (
    <section className="project-band">
      <div className="project-band-inner">
        <Link className="button-link projects-back" href={PROJECTS_PATH}>All projects</Link>
        <div className="project-band-title">
          <div>
            <h1>{project.name}</h1>
            <p>{project.description ?? "No project description has been added."}</p>
          </div>
          {status}
        </div>
        {rail && <ShelfRail total={rail.total} finished={rail.finished} />}
        <ProjectNavigation active={active} currentUser={currentUser} project={project} />
      </div>
    </section>
  );
}

type ShelfRailProps = {
  total: number;
  finished: number;
};

const RAIL_SLOTS = 36;

// The rail draws finished images as shelf facings filling up instead of a plain bar.
export function ShelfRail({ total, finished }: ShelfRailProps) {
  const filled = total === 0 ? 0 : Math.round((Math.min(finished, total) / total) * RAIL_SLOTS);
  const label =
    total === 0
      ? "No shelf images yet"
      : `${finished} of ${counted(total, "image")} finished`;
  return (
    <div className="shelf-rail" role="img" aria-label={label}>
      <span className="shelf-rail-slots" aria-hidden="true">
        {Array.from({ length: RAIL_SLOTS }, (_, index) => (
          <span key={index} className={index < filled ? "is-filled" : undefined} />
        ))}
      </span>
      <span className="shelf-rail-label" aria-hidden="true">{label}</span>
    </div>
  );
}
