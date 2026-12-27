import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProjectRouter } from "./ProjectRouter";
import { readinessResponse } from "./readinessFixture";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const VERSION_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT = {
  id: PROJECT_ID,
  name: "Retail Q3 audit",
  description: "Dhaka stores",
  project_type: "object_detection",
  created_at: "2026-08-30T08:00:00Z",
  open_version_id: VERSION_ID,
  latest_version_id: VERSION_ID,
  image_count: 24,
};
const NOT_FOUND = { detail: { code: "dataset_not_found", message: "dataset does not exist" } };

afterEach(() => {
  window.history.replaceState({}, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ProjectRouter", () => {
  it("shows the project list after sign in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => [PROJECT] }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "owner", role: "owner" }}
        onLogout={vi.fn()}
      />,
    );

    expect(screen.getByRole("heading", { name: "Projects" })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "Search projects" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "New project" })).toBeInTheDocument();
    const row = await screen.findByRole("row", { name: /Retail Q3 audit/ });
    expect(within(row).getByRole("rowheader")).toHaveTextContent(/^Retail Q3 audit/);
    expect(within(row).getByText("Dhaka stores")).toBeInTheDocument();
    expect(within(row).getByRole("cell", { name: "Object detection" })).toBeInTheDocument();
    expect(within(row).getByRole("cell", { name: "24" })).toBeInTheDocument();
    expect(within(row).getByText("Editable", { selector: "td" })).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "Open Retail Q3 audit" })).toHaveAttribute(
      "href",
      `/projects/${PROJECT_ID}`,
    );
  });

  it("creates a project and opens its first-image checklist", async () => {
    let projectCreated = false;
    let createBody: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST") {
          createBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          projectCreated = true;
          return Promise.resolve(response(201, {
            id: PROJECT_ID,
            open_version_id: VERSION_ID,
            imported_skus: 2,
          }));
        }
        if (String(_input) === `/api/dataset-versions/${VERSION_ID}/progress`) {
          return Promise.resolve(response(200, emptyProgressResponse()));
        }
        if (String(_input) === `/api/datasets/${PROJECT_ID}`) {
          return Promise.resolve(
            projectCreated ? response(200, PROJECT) : response(404, NOT_FOUND),
          );
        }
        return Promise.resolve({
          ok: true,
          json: async () => (projectCreated ? [PROJECT] : []),
        });
      }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "owner", role: "owner" }}
        onLogout={vi.fn()}
      />,
    );

    await screen.findByText("Create your first project");
    fireEvent.click(screen.getAllByRole("link", { name: "New project" })[0]!);
    fireEvent.change(screen.getByLabelText("Project name"), {
      target: { value: "Retail Q3 audit" },
    });
    fireEvent.change(screen.getByLabelText(/Description/), {
      target: { value: "Dhaka stores" },
    });
    expect(screen.getByRole("radio", { name: /Object detection/ })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: /Instance segmentation/ }));
    fireEvent.change(screen.getByLabelText(/SKU catalog CSV/), {
      target: {
        files: [new File([
          "name,upc,brand\nAurora Cola,012345678905,Aurora\nNorthstar Water,,Northstar",
        ], "catalog.csv", { type: "text/csv" })],
      },
    });
    expect(await screen.findByText("2 SKUs ready to import")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    expect(await screen.findByText("Retail Q3 audit")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "First image checklist" })).toBeInTheDocument();
    expect(screen.getByText("1 of 3 steps complete")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Upload first image" })).toBeInTheDocument();
    expect(createBody).toMatchObject({
      name: "Retail Q3 audit",
      project_type: "instance_segmentation",
      catalog: [
        { name: "Aurora Cola", upc: "012345678905", brand: "Aurora" },
        { name: "Northstar Water", upc: null, brand: "Northstar" },
      ],
    });
    expect(window.location.pathname).toBe(`/projects/${PROJECT_ID}`);

    fireEvent.click(screen.getByRole("link", { name: "Upload first image" }));
    await waitFor(() => expect(window.location.pathname).toBe(
      `/projects/${PROJECT_ID}/images`,
    ));
  });

  it("shows duplicate-name feedback without leaking API details", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST") {
          return Promise.resolve({
            ok: false,
            status: 409,
            json: async () => ({ detail: { code: "dataset_name_conflict" } }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => [] });
      }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "owner", role: "owner" }}
        onLogout={vi.fn()}
      />,
    );
    await screen.findByText("Create your first project");
    fireEvent.click(screen.getAllByRole("link", { name: "New project" })[0]!);
    fireEvent.change(screen.getByLabelText("Project name"), {
      target: { value: "Existing" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    expect(
      await screen.findByText("A project with this name already exists."),
    ).toBeInTheDocument();
  });

  it("names the clashing UPC values when the shared catalog rejects an import", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST") {
          return Promise.resolve(response(409, {
            detail: { code: "duplicate_upc", message: "hidden", upcs: ["012345678905", "4006381333931"] },
          }));
        }
        return Promise.resolve({ ok: true, json: async () => [] });
      }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "owner", role: "owner" }}
        onLogout={vi.fn()}
      />,
    );
    await screen.findByText("Create your first project");
    fireEvent.click(screen.getAllByRole("link", { name: "New project" })[0]!);
    fireEvent.change(screen.getByLabelText("Project name"), {
      target: { value: "Second store" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The catalog is shared by every project");
    expect(alert).toHaveTextContent("012345678905, 4006381333931");
    expect(alert).not.toHaveTextContent("hidden");
  });

  it("does not show project creation to an annotator", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => [PROJECT] }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "labeler", role: "annotator" }}
        onLogout={vi.fn()}
      />,
    );

    await screen.findByText("Retail Q3 audit");
    expect(screen.queryByRole("link", { name: "New project" })).not.toBeInTheDocument();
  });

  it("does not expose the creation form through an annotator deep link", async () => {
    window.history.replaceState({}, "", "/projects/new");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => [PROJECT] }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "labeler", role: "annotator" }}
        onLogout={vi.fn()}
      />,
    );

    await screen.findByText("Retail Q3 audit");
    expect(screen.queryByRole("heading", { name: "Create a project" })).not.toBeInTheDocument();
  });

  it("opens an existing project overview and its review workspace", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        if (String(input) === "/api/datasets") {
          return Promise.resolve({ ok: true, json: async () => [PROJECT] });
        }
        if (String(input) === `/api/datasets/${PROJECT_ID}`) {
          return Promise.resolve(response(200, PROJECT));
        }
        if (String(input) === `/api/dataset-versions/${VERSION_ID}/review-queue`) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              dataset_version_id: VERSION_ID,
              status: "open",
              total_risk_items: 0,
              unresolved_count: 0,
              resolved_count: 0,
              image_count: 24,
              unfinished_image_count: 0,
              unfinished_images: [],
              items: [],
              signoff: null,
            }),
          });
        }
        if (String(input) === `/api/dataset-versions/${VERSION_ID}/progress`) {
          return Promise.resolve({
            ok: true,
            json: async () => progressResponse(),
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ status: "ok", service: "shelfsight-api" }),
        });
      }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "owner", role: "owner" }}
        onLogout={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("link", { name: "Open Retail Q3 audit" }));

    expect(await screen.findByText("Project overview")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Retail Q3 audit" })).toBeInTheDocument();
    expect(screen.getAllByText("Working version")).toHaveLength(2);
    expect(screen.getByText("What happens next")).toBeInTheDocument();
    expect(await screen.findByText("Box decisions")).toBeInTheDocument();
    expect(screen.getByText("15/20")).toBeInTheDocument();
    expect(screen.getByText("9 known · 2 Unknown · 1 unassigned")).toBeInTheDocument();
    expect(screen.getByText("6/10")).toBeInTheDocument();
    expect(screen.getByText("6 finished · 1 flagged annotation")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "6 of 10 images finished" })).toBeInTheDocument();
    expect(screen.getByText("1 flag remains")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "First image checklist" })).not.toBeInTheDocument();
    expect(window.location.pathname).toBe(`/projects/${PROJECT_ID}`);

    fireEvent.click(screen.getByRole("link", { name: "Review" }));
    expect(await screen.findByText("Quality review")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("API online")).toBeInTheDocument());
    expect(window.location.pathname).toBe(`/projects/${PROJECT_ID}/review`);
    expect(window.location.search).toBe("");
  });

  it("opens a bookmarked review route after a page load", async () => {
    window.history.replaceState({}, "", `/projects/${PROJECT_ID}/review`);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        if (String(input) === "/api/datasets") {
          return Promise.resolve({ ok: true, json: async () => [PROJECT] });
        }
        if (String(input) === `/api/datasets/${PROJECT_ID}`) {
          return Promise.resolve(response(200, PROJECT));
        }
        if (String(input) === `/api/dataset-versions/${VERSION_ID}/review-queue`) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              dataset_version_id: VERSION_ID,
              status: "open",
              total_risk_items: 0,
              unresolved_count: 0,
              resolved_count: 0,
              image_count: 24,
              unfinished_image_count: 0,
              unfinished_images: [],
              items: [],
              signoff: null,
            }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ status: "ok", service: "shelfsight-api" }),
        });
      }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "reviewer", role: "reviewer" }}
        onLogout={vi.fn()}
      />,
    );

    expect(await screen.findByText("Quality review")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^Retail Q3 audit$/ })).toBeInTheDocument();
    expect(screen.queryByText(/dense-shelf-demonstration/)).not.toBeInTheDocument();
    expect(window.location.pathname).toBe(`/projects/${PROJECT_ID}/review`);
  });

  it("does not expose owner-only workspaces to an annotator", async () => {
    window.history.replaceState({}, "", `/projects/${PROJECT_ID}/catalog`);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => [PROJECT] }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "labeler", role: "annotator" }}
        onLogout={vi.fn()}
      />,
    );

    expect(await screen.findByText("Project overview")).toBeInTheDocument();
    expect(screen.queryByText("SKU catalog management")).not.toBeInTheDocument();
  });

  it("opens the models page and promotes a candidate with the expected-active guard", async () => {
    window.history.replaceState({}, "", `/projects/${PROJECT_ID}/models`);
    const candidate = {
      id: "44444444-4444-4444-8444-444444444444",
      model_role: "known_sku_detector",
      model_id: "shelf-detector",
      model_version: "cycle-1",
      model_artifact_id: VERSION_ID,
      evaluation_artifact_id: VERSION_ID,
      model_artifact_key: "artifacts/model.pth",
      evaluation_artifact_key: "artifacts/evaluation.json",
      lineage: "snapshot",
      source: null,
      training_dataset_version_id: VERSION_ID,
      evaluation_dataset_version_id: VERSION_ID,
      model_artifact_sha256: "a".repeat(64),
      evaluation_artifact_sha256: "b".repeat(64),
      configuration: {},
      compatibility: {},
      metrics: { map_50_95: 0.61, product_recall_at_iou_50: 0.93 },
      registered_by: "owner:owner",
      registered_at: "2026-09-22T08:00:00Z",
      deployment_status: "candidate",
    };
    let promoted = false;
    let promoteBody: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `/api/datasets/${PROJECT_ID}`) {
          return Promise.resolve(response(200, PROJECT));
        }
        if (url.startsWith("/api/model-registry?")) {
          return Promise.resolve(response(200, {
            models: [{ ...candidate, deployment_status: promoted ? "default" : "candidate" }],
          }));
        }
        if (url === "/api/model-deployments/known_sku_detector/promote" && init?.method === "POST") {
          promoted = true;
          promoteBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        }
        if (url.startsWith("/api/model-deployments/known_sku_detector")) {
          return Promise.resolve(promoted
            ? response(200, {
              model_role: "known_sku_detector",
              active: { ...candidate, deployment_status: "default" },
              previous: null,
              updated_by: "owner:owner",
              updated_at: "2026-09-22T09:00:00Z",
            })
            : response(404, { detail: { code: "model_deployment_not_found", message: "none" } }));
        }
        return Promise.resolve(response(404, { detail: { code: "not_found" } }));
      }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "owner", role: "owner" }}
        onLogout={vi.fn()}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Models" })).toBeInTheDocument();
    expect(await screen.findByText("No model promoted for this role")).toBeInTheDocument();
    expect(screen.getByText("61.0%")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Promote" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm promote cycle-1" }));

    expect(await screen.findByText(/Promoted by owner:owner/)).toBeInTheDocument();
    expect(promoteBody).toEqual({ entry_id: candidate.id, expected_active_id: null });
    expect(screen.queryByRole("button", { name: "Promote" })).not.toBeInTheDocument();
  });

  it("keeps the models route and the analytics tab away from annotators", async () => {
    window.history.replaceState({}, "", `/projects/${PROJECT_ID}/models`);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => Promise.resolve(
        String(input) === `/api/datasets/${PROJECT_ID}`
          ? response(200, PROJECT)
          : response(404, { detail: { code: "not_found" } }),
      )),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "labeler", role: "annotator" }}
        onLogout={vi.fn()}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Retail Q3 audit" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Models" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Analytics" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("opens the analytics workspace from the project tabs", async () => {
    window.history.replaceState({}, "", `/projects/${PROJECT_ID}`);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/datasets") {
          return Promise.resolve(response(200, [PROJECT]));
        }
        if (url === `/api/datasets/${PROJECT_ID}`) {
          return Promise.resolve(response(200, PROJECT));
        }
        if (url === `/api/dataset-versions/${VERSION_ID}/progress`) {
          return Promise.resolve(response(200, progressResponse()));
        }
        return Promise.resolve(response(409, { detail: { code: "dataset_version_not_frozen", message: "no" } }));
      }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "owner", role: "owner" }}
        onLogout={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "Retail Q3 audit" });
    fireEvent.click(screen.getByRole("link", { name: "Analytics" }));

    expect(window.location.pathname).toBe(`/projects/${PROJECT_ID}/analytics`);
    expect(await screen.findByRole("heading", { name: "Analytics unavailable" })).toBeInTheDocument();
  });

  it("gives every project tab an address of its own", async () => {
    window.history.replaceState({}, "", `/projects/${PROJECT_ID}`);
    stubProject();
    renderRouter();

    const tabs = await screen.findByRole("navigation", { name: "Project" });
    const addresses = within(tabs)
      .getAllByRole("link")
      .map((tab) => [tab.textContent, tab.getAttribute("href")]);
    expect(addresses).toEqual([
      ["Overview", `/projects/${PROJECT_ID}`],
      ["Images", `/projects/${PROJECT_ID}/images`],
      ["Review", `/projects/${PROJECT_ID}/review`],
      ["Versions", `/projects/${PROJECT_ID}/versions`],
      ["Models", `/projects/${PROJECT_ID}/models`],
      ["Analytics", `/projects/${PROJECT_ID}/analytics`],
    ]);
    expect(within(tabs).getByRole("link", { current: "page" })).toHaveTextContent("Overview");
    expect(within(tabs).getByRole("button", { name: "Annotate" })).toBeDisabled();
  });

  it("offers no review link without a working version", async () => {
    window.history.replaceState({}, "", `/projects/${PROJECT_ID}`);
    stubProject({ ...PROJECT, open_version_id: null });
    renderRouter();

    const tabs = await screen.findByRole("navigation", { name: "Project" });
    expect(within(tabs).getByRole("button", { name: "Review" })).toBeDisabled();
    expect(within(tabs).queryByRole("link", { name: "Review" })).not.toBeInTheDocument();
  });

  it.each([
    ["/projects", "Projects - CVSight"],
    ["/projects/new", "New project - CVSight"],
    [`/projects/${PROJECT_ID}`, "Retail Q3 audit - CVSight"],
    [`/projects/${PROJECT_ID}/images`, "Images - Retail Q3 audit - CVSight"],
    [`/projects/${PROJECT_ID}/versions`, "Versions - Retail Q3 audit - CVSight"],
    [`/projects/${PROJECT_ID}/models`, "Models - Retail Q3 audit - CVSight"],
    [`/projects/${PROJECT_ID}/review`, "Review QA - Retail Q3 audit - CVSight"],
    [`/projects/${PROJECT_ID}/analytics`, "Analytics - Retail Q3 audit - CVSight"],
  ])("names the page at %s", async (path, title) => {
    window.history.replaceState({}, "", path);
    stubProject();
    const { unmount } = renderRouter();

    await waitFor(() => expect(document.title).toBe(title));

    // Signing out must not leave a project's name on the tab.
    unmount();
    expect(document.title).toBe("CVSight");
  });

  it("shows a safe not-found state for an absent project", async () => {
    window.history.replaceState({}, "", `/projects/${PROJECT_ID}`);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) =>
        Promise.resolve(
          String(input) === "/api/datasets" ? response(200, []) : response(404, NOT_FOUND),
        )),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "owner", role: "owner" }}
        onLogout={vi.fn()}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Project not found" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to projects" })).toBeInTheDocument();
  });

  it("keeps the overview usable and retries unavailable progress", async () => {
    window.history.replaceState({}, "", `/projects/${PROJECT_ID}`);
    let progressAttempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        if (String(input) === "/api/datasets") {
          return Promise.resolve({ ok: true, json: async () => [PROJECT] });
        }
        if (String(input) === `/api/datasets/${PROJECT_ID}`) {
          return Promise.resolve(response(200, PROJECT));
        }
        progressAttempts += 1;
        return Promise.resolve(
          progressAttempts === 1
            ? { ok: false, status: 503, json: async () => ({}) }
            : { ok: true, json: async () => progressResponse() },
        );
      }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "owner", role: "owner" }}
        onLogout={vi.fn()}
      />,
    );

    expect(await screen.findByText("Progress unavailable")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Retail Q3 audit" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry progress" }));
    expect(await screen.findByText("Box decisions")).toBeInTheDocument();
  });

  it("opens version management with review and immutable export status", async () => {
    const RELEASE_ID = "44444444-4444-4444-8444-444444444444";
    window.history.replaceState({}, "", `/projects/${PROJECT_ID}`);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/datasets") {
          return Promise.resolve(response(200, [PROJECT]));
        }
        if (url === `/api/datasets/${PROJECT_ID}`) {
          return Promise.resolve(response(200, PROJECT));
        }
        if (url === `/api/dataset-versions/${VERSION_ID}/progress`) {
          return Promise.resolve(response(200, progressResponse()));
        }
        if (url === `/api/datasets/${PROJECT_ID}/versions`) {
          return Promise.resolve(response(200, [
            versionResponse(VERSION_ID, "working", null, RELEASE_ID),
            versionResponse(RELEASE_ID, "released", "2026-08-31T08:00:00Z", null),
          ]));
        }
        if (url === `/api/dataset-versions/${VERSION_ID}/review-queue`) {
          return Promise.resolve(response(200, {
            total_risk_items: 12,
            unresolved_count: 2,
            resolved_count: 10,
            unfinished_image_count: 1,
          }));
        }
        if (url === `/api/dataset-versions/${VERSION_ID}/readiness`) {
          return Promise.resolve(response(200, readinessResponse(VERSION_ID)));
        }
        throw new Error(`unexpected request: ${url}`);
      }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "owner", role: "owner" }}
        onLogout={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("link", { name: "Versions" }));
    expect(await screen.findByRole("heading", { name: "Versions and releases" })).toBeInTheDocument();
    expect(screen.getByText("2 unresolved")).toBeInTheDocument();
    expect(
      screen.getByText("10 of 12 risk items resolved. 1 photo is unfinished."),
    ).toBeInTheDocument();
    expect(await screen.findByText(/^Since version 1: 2 photos added/)).toBeInTheDocument();
    expect(screen.getByText(/2 unfinished photos left out/)).toBeInTheDocument();
    expect(screen.getByText("22", { selector: ".release-version-facts strong" })).toBeInTheDocument();
    expect(screen.getByText(/reviewer:qa/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Detection ZIP/ })).toHaveAttribute(
      "href",
      `/api/dataset-versions/${RELEASE_ID}/exports/detection`,
    );
    expect(window.location.pathname).toBe(`/projects/${PROJECT_ID}/versions`);
  });

  it.each([
    [0, "Ready for sign-off"],
    [5, "5 unfinished photos"],
  ])("starts the next working version with %i unfinished photos", async (unfinishedPhotos, label) => {
    const RELEASE_ID = "44444444-4444-4444-8444-444444444444";
    const frozenProject = {
      ...PROJECT,
      open_version_id: null,
      latest_version_id: RELEASE_ID,
    };
    let created = false;
    window.history.replaceState({}, "", `/projects/${PROJECT_ID}/versions`);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/datasets") {
          return Promise.resolve(response(200, [created ? PROJECT : frozenProject]));
        }
        if (url === `/api/datasets/${PROJECT_ID}`) {
          return Promise.resolve(response(200, created ? PROJECT : frozenProject));
        }
        if (url === `/api/datasets/${PROJECT_ID}/versions` && init?.method === "POST") {
          created = true;
          return Promise.resolve(response(201, { id: VERSION_ID }));
        }
        if (url === `/api/datasets/${PROJECT_ID}/versions`) {
          return Promise.resolve(response(200, created
            ? [
                versionResponse(VERSION_ID, "working", null, RELEASE_ID),
                versionResponse(RELEASE_ID, "released", "2026-08-31T08:00:00Z", null),
              ]
            : [versionResponse(RELEASE_ID, "released", "2026-08-31T08:00:00Z", null)]));
        }
        if (url === `/api/dataset-versions/${VERSION_ID}/review-queue`) {
          return Promise.resolve(response(200, {
            total_risk_items: 0,
            unresolved_count: 0,
            resolved_count: 0,
            unfinished_image_count: unfinishedPhotos,
          }));
        }
        if (url === `/api/dataset-versions/${VERSION_ID}/readiness`) {
          return Promise.resolve(response(200, readinessResponse(VERSION_ID)));
        }
        throw new Error(`unexpected request: ${url}`);
      }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "owner", role: "owner" }}
        onLogout={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Start next working version" }));
    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(screen.getByText("Working version open")).toBeInTheDocument();
  });

  it.each([
    ["owner", "Background jobs"],
    ["annotator", "Projects"],
  ] as const)("opens the background jobs only for the owner: %s", async (role, heading) => {
    window.history.replaceState({}, "", "/jobs");
    stubProject();

    render(<ProjectRouter currentUser={{ username: "someone", role }} onLogout={vi.fn()} />);

    expect(await screen.findByRole("heading", { name: heading, level: 1 })).toBeInTheDocument();
    expect(screen.queryAllByRole("link", { name: "Jobs" })).toHaveLength(
      role === "owner" ? 1 : 0,
    );
  });

  it("handles a malformed project route without crashing", async () => {
    window.history.replaceState({}, "", "/projects/%ZZ/review");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => [] }),
    );

    render(
      <ProjectRouter
        currentUser={{ username: "owner", role: "owner" }}
        onLogout={vi.fn()}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Projects" })).toBeInTheDocument();
  });
});

function progressResponse() {
  return {
    dataset_version_id: VERSION_ID,
    images: { total: 10, finished: 6 },
    annotations: { total: 20, decided: 15 },
    identity: {
      accepted_products: 12,
      known_products: 9,
      unknown_products: 2,
      unassigned_products: 1,
    },
    qa: { reviewed_images: 4, flagged_annotations: 1 },
  };
}

function emptyProgressResponse() {
  return {
    dataset_version_id: VERSION_ID,
    images: { total: 0, finished: 0 },
    annotations: { total: 0, decided: 0 },
    identity: {
      accepted_products: 0,
      known_products: 0,
      unknown_products: 0,
      unassigned_products: 0,
    },
    qa: { reviewed_images: 0, flagged_annotations: 0 },
  };
}

function versionResponse(
  id: string,
  status: "working" | "released",
  snapshotAt: string | null,
  parentVersionId: string | null,
) {
  return {
    id,
    dataset_id: PROJECT_ID,
    parent_version_id: parentVersionId,
    created_at: status === "working" ? "2026-09-01T08:00:00Z" : "2026-08-30T08:00:00Z",
    snapshot_at: snapshotAt,
    status,
    image_count: 24,
    review_signoff: status === "released" ? {
      signed_by: "reviewer:qa",
      signed_at: "2026-08-31T08:00:00Z",
      reviewed_annotation_count: 180,
      risk_item_count: 12,
      left_out_image_count: 2,
    } : null,
    export_types: status === "released" ? ["detection"] : [],
  };
}

function renderRouter() {
  return render(
    <ProjectRouter currentUser={{ username: "owner", role: "owner" }} onLogout={vi.fn()} />,
  );
}

function stubProject(project: object = PROJECT) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/datasets") {
        return Promise.resolve(response(200, [project]));
      }
      if (url === `/api/datasets/${PROJECT_ID}`) {
        return Promise.resolve(response(200, project));
      }
      if (url === `/api/datasets/${PROJECT_ID}/versions`) {
        return Promise.resolve(response(200, []));
      }
      return Promise.resolve(response(404, NOT_FOUND));
    }),
  );
}

function response(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}
