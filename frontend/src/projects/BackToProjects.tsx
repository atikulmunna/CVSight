import { Link } from "../Link";
import { PROJECTS_PATH } from "./paths";

export function BackToProjects() {
  return <Link className="button-link" href={PROJECTS_PATH}>Back to projects</Link>;
}
