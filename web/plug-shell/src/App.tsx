import { Activity as PanelActivity, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowLeft,
  Bot,
  Workflow,
  CalendarClock,
  Blocks,
  Box,
  Check,
  ChevronsUpDown,
  Columns3,
  Flag,
  GitPullRequest,
  Hand,
  Layers,
  LogOut,
  Menu,
  Moon,
  Plus,
  Search,
  Settings2,
  Shield,
  SlidersHorizontal,
  Sun,
  X,
} from "lucide-react";
import { AgentsView } from "./plugins/agents";
import { shellLayout } from "./shellManifest";
import { PlugClient } from "./api/plugClient";
import type { GraphNode, LiveStatus, Session, SpaceSummary, Spec } from "./api/types";
import { AuthGate, HostAuthGate, PasskeyStepUp, type StepRequest } from "./components/AuthGate";
import NewSurface from "./components/NewSurface";
import { SpaceAccess } from "./components/SpaceAccess";
import { SpacesHub } from "./components/SpacesHub";
import { Empty, Principal } from "./components/UI";
import { CountBadge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu";
import { Sidebar, ProjectTree, OrphanMilestones, NavItem, GroupLabel, byName } from "./components/Sidebar";
import ProjectOverview from "./surfaces/ProjectOverview";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "./components/ui/dialog";
import { Kbd } from "./components/ui/input";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "./components/ui/sheet";
import { decisionItems, splitQueue } from "./decisions";
import { invalidateDiscussions } from "./hooks/useDiscussion";
import { useIsDesktop } from "./hooks/useMediaQuery";
import { cn } from "./lib/utils";
import {
  applyCommits,
  field,
  loadGraph,
  nameOf,
  projectPlacementEdges,
  related,
  specOf,
  surfaceTitle,
  typeLabel,
  ticket,
  type Graph,
} from "./model";
import { useHashRoute, type Route, type View, type ProjectTab } from "./route";
import BundleHost from "./surfaces/BundleHost";
import Decisions from "./surfaces/Decisions";
import DeclarativeRenderer from "./surfaces/DeclarativeRenderer";
import Detail from "./surfaces/Detail";
import IssueViews from "./surfaces/IssueViews";
import { Timeline } from "./surfaces/Reviews";
import SchemaForm from "./surfaces/SchemaForm";
import { SEARCH_EVENT, Workspace, type Work } from "./workspace";

/* ------------------------------------------------------------------ */
/* Navigation pieces                                                   */
/* ------------------------------------------------------------------ */

const ActivityView = lazy(() => import("./activity"));
const SchedulesView = lazy(() => import("./plugins/schedules"));
const AutomationsView = lazy(() => import("./plugins/subscriptions").then(m => ({ default: m.AutomationsView })));

function ConnectionDot({ status, label }: { status: LiveStatus; label?: boolean }) {
  const tone =
    status === "Live"
      ? "bg-success"
      : status === "Demo"
        ? "bg-state-review"
        : "bg-warning animate-pulse";
  const text = status === "Demo" ? "Local demo" : status;
  return (
    <span
      className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
      role="status"
      aria-label={"Connection: " + text}
      title={"Connection: " + text}
    >
      <span aria-hidden className={cn("size-2 rounded-full", tone)} />
      {label && <span aria-hidden>{text}</span>}
    </span>
  );
}

const OntologyExplorer = lazy(() => import("./ontology/Explorer"));

const viewTitle = (view: View | undefined, tasksLabel: string, surface?: GraphNode) => {
  switch (view?.name) {
    case "activity": return "Activity";
    case "agents": return "Agents";
    case "automations": return "Automations";
    case "schedules": return "Schedules";
    case "decisions":
      return "Decisions";
    case "work":
      return tasksLabel;
    case "releases":
      return "Releases & Milestones";
    case "admin":
      return view.tool === "access" ? "Space access" : "Ontology";
    case "surface":
      return surface ? surfaceTitle(surface) : "Surface";
    default:
      return "Plug";
  }
};

/* ------------------------------------------------------------------ */
/* Shell                                                               */
/* ------------------------------------------------------------------ */

function Shell({
  client,
  session,
  logout,
  switchSpace,
  openSpaces,
}: {
  client: PlugClient;
  session: Session;
  logout: () => Promise<void>;
  switchSpace: (id: string) => void;
  openSpaces?: () => void;
}) {
  const [graph, setGraph] = useState<Graph | null>(null),
    [status, setStatus] = useState<LiveStatus>("Connecting"),
    [error, setError] = useState(""),
    [plugins, setPlugins] = useState<string[]>([]),
    [spaces, setSpaces] = useState<SpaceSummary[]>([{ space_id: client.space }]);
  const [modal, setModal] = useState<"" | "surface" | "create">(""),
    [createScope, setCreateScope] = useState<{ project: string; milestone?: string }>(),
    [newType, setNewType] = useState("task"),
    [step, setStep] = useState<StepRequest | null>(null),
    [sheet, setSheet] = useState<"" | "projects" | "more">("");
  const [revision, setRevision] = useState(0);
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    localStorage.getItem("plug.theme") === "light" ? "light" : "dark",
  );
  const [route, navigate] = useHashRoute();
  const desktop = useIsDesktop();
  const refresh = useRef<() => void>(() => {});
  const detailPushed = useRef(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("plug.theme", theme);
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", theme === "dark" ? "#090909" : "#fbfbfa");
  }, [theme]);

  /* Graph sync: full snapshot first, then incremental history diffs per SSE commit. */
  useEffect(() => {
    let active = true,
      running = false,
      pending = false,
      stop: (() => void) | undefined,
      timer: ReturnType<typeof setTimeout> | undefined,
      initialized = false,
      loadedGraph: Graph | null = null,
      loadedRev = 0;
    async function sync() {
      if (!active) return;
      if (running) {
        pending = true;
        return;
      }
      running = true;
      try {
        if (!initialized) {
          const meta = await client.rpc("space.meta", {});
          if (!active) return;
          loadedRev = meta.head_rev;
          setRevision(meta.head_rev);
          stop = client.events(
            meta.head_rev,
            (rev) => {
              setRevision(rev);
              schedule();
            },
            (s) => {
              if (!active) return;
              setStatus(s);
              if (s === "Reconnecting" && !client.demo) {
                // Probe the cookie after a disconnect. AuthGate handles an HTTP 401.
                void client.me().catch(() => {});
              }
            },
          );
          initialized = true;
        }
        if (!client.demo && loadedGraph) {
          try {
            const [{ entries }, { leases }] = await Promise.all([
              client.rpc("history.list", { after_rev: loadedRev, limit: 100 }),
              client.rpc("lease.list", {}),
            ]);
            if (!active) return;
            const canPatch = entries.every((e, i) =>
              e.rev === loadedRev + i + 1 && !e.redacted && e.ontology_rev === loadedGraph!.ontology.version
            );
            if (canPatch) {
              if (entries.length > 0) {
                loadedRev = entries[entries.length - 1].rev;
                setRevision(loadedRev);
              }
              invalidateDiscussions(client, entries);
              loadedGraph = applyCommits(loadedGraph, entries, leases);
              setGraph(loadedGraph);
              if (entries.length === 100) pending = true;
              return;
            }
          } catch {
            // Fall through to a full snapshot load if incremental history fails.
          }
        }
        const metaBefore = await client.rpc("space.meta", {});
        if (!active) return;
        const snapshot = await loadGraph(client, () => active);
        if (active) {
          if (loadedGraph) invalidateDiscussions(client);
          loadedGraph = snapshot;
          loadedRev = metaBefore.head_rev;
          setRevision(metaBefore.head_rev);
          setGraph(snapshot);
        }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : String(e));
      } finally {
        running = false;
        if (pending) {
          pending = false;
          schedule();
        }
      }
    }
    function schedule() {
      if (active && timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          void sync();
        }, 80);
      }
    }
    refresh.current = schedule;
    void sync();
    let discoveryRequest = 0;
    const discover = async () => {
      const request = ++discoveryRequest;
      const result = await client.plugins().catch(() => ({ plugins: [] as string[] }));
      if (active && request === discoveryRequest) setPlugins(result.plugins);
    };
    void discover();
    window.addEventListener("focus", discover);
    client.extensionChanges.addEventListener("change", discover);
    client
      .spaces()
      .then((data) => {
        if (!active) return;
        const map = new Map<string, SpaceSummary>();
        for (const s of data.spaces) map.set(s.space_id, s);
        if (!map.has(client.space)) map.set(client.space, { space_id: client.space });
        setSpaces([...map.values()]);
      })
      .catch((e) => {
        if (active) setError(String(e));
      });
    return () => {
      active = false;
      window.removeEventListener("focus", discover);
      client.extensionChanges.removeEventListener("change", discover);
      clearTimeout(timer);
      stop?.();
    };
  }, [client]);
  useEffect(() => {
    if (!graph) return;
    const now = Date.now();
    const ends = Array.from(graph.leases.values(), (l) => l.expires_at_ms).filter((end) => end > now);
    if (!ends.length) return;
    const timer = setTimeout(
      () => refresh.current(),
      Math.min(Math.min(...ends) - now + 1, 2147483647),
    );
    return () => clearTimeout(timer);
  }, [graph]);

  const run = useCallback(async (action: () => Promise<unknown>) => {
    try {
      setError("");
      await action();
      refresh.current();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  }, []);

  const needsYou = useMemo(
    () => (graph ? splitQueue(decisionItems(graph, session)).needsYou.length : 0),
    [graph, session],
  );

  /* Default landing: Decisions when something needs a decision, else Work. */
  useEffect(() => {
    if (!graph || route.view) return;
    navigate(
      { view: needsYou > 0 ? { name: "decisions" } : { name: "work", mode: "board" } },
      { replace: true },
    );
  }, [graph, route.view, needsYou, navigate]);

  const go = (view: View, extra?: Partial<Route>) => {
    setSheet("");
    navigate({ view, node: "", detail: "", ...(["activity", "agents", "automations", "schedules"].includes(view.name) ? {project: "", milestone: ""} : {}), ...extra });
  };
  const openProject = (id: string, tab: ProjectTab = "overview", milestone = "") =>
    go({ name: "project", id, tab }, { project: id, milestone });
  const setScope = (scope: Partial<Pick<Route, "project" | "milestone">>) => {
    setSheet("");
    navigate({ ...(route.view?.name === "project" ? { view: { name: "work", mode: "board" } as View } : {}), project: "", milestone: "", ...scope }, { replace: true });
  };
  const create = useCallback<Work["create"]>((type = "task", scope) => {
    setSheet("");
    setCreateScope(scope);
    setNewType(type);
    setModal("create");
  }, []);
  const graphMode = (route.view?.name === "work" || route.view?.name === "project" && route.view.tab === "work") && route.view.mode === "graph";
  const drawerId = graphMode ? route.detail : route.node;
  const origin = history.state?.detailOrigin;
  const previousDetail = drawerId && origin?.to === drawerId && origin?.space === client.space && origin.from !== drawerId
    ? graph?.byId.get(origin.from) : undefined;
  const inspect = useCallback<Work["inspect"]>(
    (n, options) => {
      const next = graphMode ? { detail: n.id } : { node: n.id };
      if (options?.follow && drawerId && drawerId !== n.id) {
        navigate(next, { replace: false, state: { detailOrigin: { space: client.space, from: drawerId, to: n.id } } });
      } else {
        detailPushed.current = !drawerId;
        navigate(next);
      }
    },
    [navigate, drawerId, graphMode, client.space],
  );
  const closeDetail = () => {
    if (previousDetail) return history.back();
    if (detailPushed.current) {
      detailPushed.current = false;
      history.back();
    } else navigate(graphMode ? { detail: "" } : { node: "" }, { replace: true });
  };
  const openDecision = useCallback(
    (id: string) => {
      detailPushed.current = false;
      setSheet("");
      navigate({ view: { name: "decisions", id }, node: "" });
    },
    [navigate],
  );

  const view = route.view;
  const surface = view?.name === "surface" ? graph?.byId.get(view.id) : undefined;
  const scopeNode = surface && graph ? related(graph, surface, "surface_scope")[0] : undefined;
  const activeProject =
    route.project || (scopeNode?.node_type === "project" ? scopeNode.id : "");
  const activeMilestone =
    route.milestone || (scopeNode?.node_type === "milestone" ? scopeNode.id : "");
  const projectNode = route.project ? graph?.byId.get(route.project) : undefined;
  const milestoneNode = route.milestone ? graph?.byId.get(route.milestone) : undefined;
  const surfaces = graph?.nodes.filter((n) => n.node_type === "_surface") ?? [];
  const orphanMilestones = useMemo(
    () =>
      graph
        ? graph.nodes
            .filter(
              (n) =>
                n.node_type === "milestone" &&
                !related(graph, n, "in_project").some((p) => p.node_type === "project"),
            )
            .sort(byName)
        : [],
    [graph],
  );
  const taskLabel = typeLabel(graph?.ontology, "task");
  const tasksLabel = taskLabel + "s";
  const title = viewTitle(view, tasksLabel, surface);
  const cachedDetail = drawerId ? graph?.byId.get(drawerId) : undefined;
  const [fetchedDetail, setFetchedDetail] = useState<{ id: string; client: PlugClient; node?: GraphNode }>();
  useEffect(() => {
    if (!drawerId || cachedDetail || !graph) return;
    let active = true;
    client.rpc("node.get", { node_id: drawerId }).then(node => {
      if (active) setFetchedDetail({ id: drawerId, client, node });
    }).catch(() => { if (active) setFetchedDetail({ id: drawerId, client }); });
    return () => { active = false; };
  }, [drawerId, cachedDetail, client, graph, revision]);
  const fetched = fetchedDetail?.client === client && fetchedDetail.id === drawerId ? fetchedDetail : undefined;
  const detailNode = cachedDetail ?? fetched?.node;
  const searchable = view?.name === "decisions" || view?.name === "work";

  const work: Work | null = graph
    ? {
        client,
        graph,
        session,
        plugins,
        project: activeProject,
        milestone: activeMilestone,
        run,
        create,
        inspect,
        stepUp: setStep,
        openDecision,
        refresh: () => refresh.current(),
        desktop,
        headRev: revision,
        graphSelection: graphMode ? route.node : undefined,
        selectGraphNode: graphMode ? id => navigate({node: id}, {replace: true}) : undefined,
        jumpToProjectGraph: id => go({name: "project", id, tab: "work", mode: "graph"}, {project: id, milestone: ""}),
      }
    : null;

  let content: React.ReactNode = null;
  if (graph)
    switch (view?.name) {
      case "activity":
        content = <div className="flex h-full min-h-0 flex-col px-3 pt-3 desk:px-5 desk:pt-4">
          <ActivityView client={client} graph={graph} headRev={revision} onInspectNode={inspect} placementEdges={projectPlacementEdges} />
        </div>;
        break;
      case "agents":
        content = plugins.includes("plug.agents") ? (
          <AgentsView
            selectedId={view.id}
            onSelect={(id, opts) => navigate({ view: { name: "agents", ...(id ? { id } : {}) } }, opts)}
          />
        ) : <Empty>Agents are unavailable in this space.</Empty>;
        break;
      case "schedules":
        content = plugins.includes("plug.schedules") ? <SchedulesView /> : <Empty>Schedules are unavailable in this space.</Empty>;
        break;
      case "automations":
        content = plugins.includes("plug.subscriptions") ? <AutomationsView /> : <Empty>Automations are unavailable in this space.</Empty>;
        break;
      case "project":
        content = projectNode?.node_type === "project"
          ? <ProjectOverview key={projectNode.id} node={projectNode} tab={view.tab} mode={view.mode === "list" ? "table" : view.mode ?? "board"}
              onModeChange={m => navigate({view: {...view, mode: m === "table" ? "list" : m}, node: "", detail: ""}, {replace: true})} openProject={openProject} />
          : <Empty>Project unavailable.</Empty>;
        break;
      case "decisions":
        content = (
          <Decisions
            selectedId={view.id}
            onSelect={(id, opts) => navigate({ view: { name: "decisions", id } }, opts)}
          />
        );
        break;
      case "work":
        content = (
          <IssueViews
            spec={{ kind: "board", node_type: "task" }}
            mode={view.mode === "list" ? "table" : view.mode}
            onModeChange={(m) =>
              navigate({ view: { name: "work", mode: m === "table" ? "list" : m }, node: "", detail: "" }, { replace: true })
            }
          />
        );
        break;
      case "releases":
        content = <Timeline />;
        break;
      case "admin":
        content = view.tool === "access" ? (
          <div className="mx-auto w-full max-w-4xl px-4 py-6 desk:px-6">
            <SpaceAccess
              client={client}
              currentSubject={
                session.actor?.claims?.iss && session.actor?.claims?.sub
                  ? `oidc:${String(session.actor.claims.iss)}|${String(session.actor.claims.sub)}`
                  : undefined
              }
            />
          </div>
        ) : (
          <OntologyExplorer selected={view.type} direction={view.direction} overview={view.overview}
            onOverview={() => navigate({ view: { name: "admin", tool: "ontology", overview: true } }, { replace: false })}
            onDirection={direction => navigate({ view: { ...view, direction } }, { replace: true })}
            onSelect={(type, source) => navigate({ view: { ...view, type, direction: undefined, overview: undefined } }, { replace: false, state: source ? { ontologySource: source } : null })} />
        );
        break;
      case "surface":
        if (!surface) content = <Empty>This surface no longer exists.</Empty>;
        else if (surface.fields.surface_kind === "bundle")
          content = (
            <BundleHost
              key={surface.id + "/" + field(surface, "blob_digest")}
              client={client}
              surface={surface}
              actor={session.actor!}
              target={scopeNode?.id}
              refreshKey={revision}
              theme={theme}
            />
          );
        else {
          const spec: Spec = specOf(surface) ?? { kind: "board", node_type: "task" };
          content = (
            <DeclarativeRenderer key={surface.id} spec={spec} target={scopeNode?.id} />
          );
        }
        break;
    }

  const scopeChips = (projectNode || milestoneNode) && (
    <div className="flex min-w-0 items-center gap-1.5">
      {[projectNode, milestoneNode].map(
        (n) =>
          n && (
            <span
              key={n.id}
              className="inline-flex h-7 min-w-0 items-center gap-1 rounded-full border border-border bg-muted pr-1 pl-2.5 text-xs font-medium text-subtle-foreground"
            >
              {n.node_type === "milestone" ? <Flag className="size-3 shrink-0" /> : <Layers className="size-3 shrink-0" />}
              <span className="max-w-[10rem] truncate">{nameOf(n)}</span>
              <button
                type="button"
                aria-label={"Clear " + n.node_type + " scope"}
                onClick={() =>
                  setScope(n.node_type === "milestone" ? { project: route.project } : { milestone: route.milestone })
                }
                className="inline-flex size-5 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </span>
          ),
      )}
    </div>
  );

  const currentSpaceInfo = spaces.find((s) => s.space_id === client.space);
  const canManageSpaceAccess =
    !client.demo &&
    (currentSpaceInfo?.is_admin === true ||
      session.principal_node?.fields?.role === "admin" ||
      session.actor?.authentication_plugin === "builtin.anonymous_loopback");

  const workspaceTools = (touch: boolean) => (
    <div className="grid gap-0.5">
      <NavItem
        icon={<SlidersHorizontal />}
        label="Ontology"
        active={view?.name === "admin" && view.tool === "ontology"}
        className={touch ? "h-11 text-[15px]" : undefined}
        onClick={() => go({ name: "admin", tool: "ontology" })}
      />
      {canManageSpaceAccess && (
        <NavItem
          icon={<Shield />}
          label="Space access"
          active={view?.name === "admin" && view.tool === "access"}
          className={touch ? "h-11 text-[15px]" : undefined}
          onClick={() => go({ name: "admin", tool: "access" })}
        />
      )}
      {surfaces.map((n) => (
        <NavItem
          key={n.id}
          icon={<Blocks />}
          label={surfaceTitle(n)}
          active={view?.name === "surface" && view.id === n.id}
          className={touch ? "h-11 text-[15px]" : undefined}
          onClick={() => go({ name: "surface", id: n.id })}
        />
      ))}
      <NavItem
        icon={<Plus />}
        label="New surface"
        className={touch ? "h-11 text-[15px]" : undefined}
        onClick={() => {
          setSheet("");
          setModal("surface");
        }}
      />
      <NavItem
        icon={theme === "dark" ? <Sun /> : <Moon />}
        label={theme === "dark" ? "Light theme" : "Dark theme"}
        className={touch ? "h-11 text-[15px]" : undefined}
        onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
      />
      <div
        className={cn(
          "flex items-center gap-2.5 px-2 text-xs text-muted-foreground",
          touch ? "h-11" : "h-8",
        )}
      >
        <Box className="size-4 shrink-0" />
        <span className="min-w-0 flex-1">Revision</span>
        <span className="font-mono tabular-nums">{revision}</span>
      </div>
      <NavItem
        icon={<LogOut />}
        label="Sign out"
        className={touch ? "h-11 text-[15px]" : undefined}
        onClick={() => void logout()}
      />
    </div>
  );

  const spacePicker = openSpaces || spaces.length > 1 ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Space"
          className="inline-flex h-8 min-w-0 flex-1 items-center justify-between gap-1.5 rounded-md px-2 text-left text-[13px] font-medium text-foreground transition-colors hover:bg-accent"
        >
          <span className="truncate">{currentSpaceInfo?.display_name || client.space}</span>
          <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-52">
        {spaces.map((s) => (
          <DropdownMenuItem
            key={s.space_id}
            onSelect={() => {
              if (s.space_id !== client.space) switchSpace(s.space_id);
            }}
          >
            <Check
              className={cn(
                "size-3.5 shrink-0",
                s.space_id === client.space ? "opacity-100" : "opacity-0",
              )}
            />
            <span className="min-w-0 flex-1 truncate">
              {s.display_name || s.space_id}
            </span>
          </DropdownMenuItem>
        ))}
        {openSpaces && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={openSpaces}>
              <Settings2 className="size-3.5 shrink-0 text-muted-foreground" />
              Manage spaces
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : (
    <span className="min-w-0 flex-1 truncate px-1 text-[13px] font-medium text-foreground">
      {currentSpaceInfo?.display_name || client.space}
    </span>
  );

  const { navigation } = shellLayout(graph?.ontology, desktop);
  const sidebar = <Sidebar side={navigation === "right" ? "right" : "left"} graph={graph} session={session} view={view} route={route}
    spacePicker={spacePicker} tools={workspaceTools(false)} orphanMilestones={orphanMilestones}
    hasAgents={plugins.includes("plug.agents")} hasSchedules={plugins.includes("plug.schedules")} hasSubscriptions={plugins.includes("plug.subscriptions")} needsYou={needsYou} go={go} inspect={inspect} setScope={setScope} openProject={openProject} create={create} />;

  const header = (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3 desk:px-5">
      <h1 className="min-w-0 truncate text-[15px] font-semibold tracking-[-0.01em]">{title}</h1>
      {view?.name === "decisions" ? (
        <CountBadge count={needsYou} tone={needsYou ? "attention" : "neutral"} aria-label={needsYou + " need you"} />
      ) : (
        needsYou > 0 &&
        desktop && (
          <button
            type="button"
            onClick={() => go({ name: "decisions" })}
            className="inline-flex h-6 items-center gap-1 rounded-full border border-attention/40 bg-attention/10 px-2 text-xs font-medium text-attention hover:bg-attention/18"
          >
            <Hand className="size-3" />
            {needsYou} need you
          </button>
        )
      )}
      {desktop && scopeChips}
      <span className="flex-1" />
      {searchable && (
        <Button
          variant="ghost"
          size={desktop ? "icon-sm" : "icon-touch"}
          aria-label={view?.name === "decisions" ? "Search and filter decisions" : "Search " + tasksLabel.toLowerCase()}
          onClick={() => window.dispatchEvent(new Event(SEARCH_EVENT))}
        >
          <Search />
        </Button>
      )}
      {view?.name === "work" && graph && (
        <Button
          size={desktop ? "sm" : "icon-touch"}
          variant={desktop ? "default" : "ghost"}
          aria-label={"New " + taskLabel.toLowerCase()}
          onClick={() => create("task")}
        >
          <Plus />
          {desktop && (
            <>
              New {taskLabel.toLowerCase()} <Kbd className="border-primary-foreground/20 bg-primary-foreground/10 text-primary-foreground">C</Kbd>
            </>
          )}
        </Button>
      )}
      <ConnectionDot status={status} label={desktop} />
    </header>
  );

  const tabs = (
    <nav
      aria-label="Primary"
      className="box-content flex h-14 shrink-0 border-t border-border bg-background pb-[env(safe-area-inset-bottom)]"
    >
      {(
        [
          ["Decide", <Hand key="i" />, view?.name === "decisions", () => go({ name: "decisions" }), needsYou],
          [tasksLabel, <Columns3 key="i" />, view?.name === "work", () => go({ name: "work", mode: view?.name === "work" ? view.mode : "board" }), 0],
          ["Projects", <Layers key="i" />, sheet === "projects" || !!route.project, () => setSheet("projects"), 0],
          ["More", <Menu key="i" />, sheet === "more" || ["releases", "admin", "surface", "activity", "agents", "automations", "schedules"].includes(view?.name ?? ""), () => setSheet("more"), 0],
        ] as const
      ).map(([label, icon, active, onClick, count]) => (
        <button
          key={label}
          type="button"
          aria-current={active ? "page" : undefined}
          onClick={onClick}
          className={cn(
            "relative flex min-h-[44px] flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium text-muted-foreground transition-colors [&>svg]:size-5",
            active && "text-foreground",
          )}
        >
          {icon}
          {label}
          {count > 0 && (
            <CountBadge count={count} className="absolute top-1 left-[calc(50%+4px)]" aria-label={count + " need you"} />
          )}
        </button>
      ))}
    </nav>
  );

  return (
    <div className="flex h-dvh overflow-hidden bg-background text-foreground">
      {navigation === "left" && <Workspace.Provider value={work}>{sidebar}</Workspace.Provider>}
      <main className="flex min-w-0 flex-1 flex-col">
        {view?.name !== "project" && header}
        {!desktop && view?.name !== "project" && scopeChips && (
          <div className="flex h-10 shrink-0 items-center gap-2 overflow-x-auto border-b border-border px-3">
            {scopeChips}
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="flex shrink-0 items-center gap-3 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-[13px] text-destructive"
          >
            <span className="min-w-0 flex-1 break-words">{error}</span>
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                setError("");
                refresh.current();
              }}
            >
              Retry
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="Dismiss error" onClick={() => setError("")}>
              <X className="size-3.5" />
            </Button>
          </div>
        )}
        <div
          className="min-h-0 flex-1 overflow-y-auto"
          style={desktop ? undefined : ({ "--safe-bottom": "0px" } as React.CSSProperties)}
        >
          {work ? (
            <Workspace.Provider value={work}><Suspense fallback={<p role="status">Loading view…</p>}>{content}</Suspense></Workspace.Provider>
          ) : (
            <div className="flex h-full items-center justify-center gap-2 text-[13px] text-muted-foreground">
              <span className="size-2 animate-pulse rounded-full bg-primary" />
              Loading workspace…
            </div>
          )}
        </div>
        {navigation === "bottom" && tabs}
      </main>
      {navigation === "right" && <Workspace.Provider value={work}>{sidebar}</Workspace.Provider>}

      {work && (
        <Workspace.Provider value={work}>
          <Dialog open={modal === "create"} onOpenChange={(o) => !o && setModal("")}>
            <DialogContent aria-describedby={undefined}>
              <DialogHeader>
                <DialogTitle>{"Create " + (graph?.ontology.node_types[newType]?.display_name.toLowerCase() ?? newType)}</DialogTitle>
              </DialogHeader>
              <DialogBody>
                <SchemaForm scope={createScope} decision={newType === "decision"} type={newType === "decision" ? "task" : newType} done={() => setModal("")} />
              </DialogBody>
            </DialogContent>
          </Dialog>
          <Dialog open={modal === "surface"} onOpenChange={(o) => !o && setModal("")}>
            <DialogContent aria-describedby={undefined}>
              <DialogHeader>
                <DialogTitle>New surface</DialogTitle>
              </DialogHeader>
              <DialogBody>
                <NewSurface
                  done={(id) => {
                    setModal("");
                    if (id) go({ name: "surface", id });
                  }}
                />
              </DialogBody>
            </DialogContent>
          </Dialog>
          <Sheet open={!!drawerId} onOpenChange={(o) => !o && closeDetail()}>
            <SheetContent side={desktop ? "right" : "bottom"} className={desktop ? undefined : "h-[92dvh]"} aria-describedby={undefined}>
              <SheetHeader className="border-b border-border py-0">
                <SheetTitle className="flex items-center gap-2 text-[13px] font-medium text-muted-foreground">
                  {previousDetail ? <Button autoFocus variant="ghost" size="sm" className="-ml-2 min-w-0 shrink max-desk:min-h-11"
                    title={"Back to " + nameOf(previousDetail)} onClick={() => history.back()}>
                    <ArrowLeft /><span className="truncate">Back to {nameOf(previousDetail)}</span>
                  </Button> : "Details"}
                  {detailNode && !previousDetail && <span className="truncate font-mono text-xs" title={ticket(detailNode)}>{ticket(detailNode)}</span>}
                </SheetTitle>
              </SheetHeader>
              {/* Keep only the immediate source panel, with its scroll position and
                  draft in memory. Hidden panels pause their subscriptions. */}
              {[previousDetail, detailNode].map(node => node && (
                <PanelActivity key={node.id} mode={node === detailNode ? "visible" : "hidden"}>
                  <SheetBody className="pt-4 desk:px-6">
                    <Detail node={node} spec={surface && specOf(surface)} onOpenGraph={id => {
                      detailPushed.current = false;
                      go({name: "work", mode: "graph"}, {project: "", milestone: "", node: id});
                    }} />
                  </SheetBody>
                </PanelActivity>
              ))}
              {!detailNode && <SheetBody className="pt-4 desk:px-6">
                <p role="status">{fetched ? "This item is unavailable." : "Loading item…"}</p>
              </SheetBody>}
            </SheetContent>
          </Sheet>
          {navigation === "bottom" && (
            <>
              <Sheet open={sheet === "projects"} onOpenChange={(o) => !o && setSheet("")}>
                <SheetContent side="bottom" aria-describedby="projects-desc">
                  <SheetHeader>
                    <SheetTitle>Projects</SheetTitle>
                    <SheetDescription id="projects-desc">
                      Choose a project or milestone.
                    </SheetDescription>
                  </SheetHeader>
                  <SheetBody className="grid gap-0.5">
                    <NavItem
                      icon={<Layers />}
                      label="All projects"
                      active={!route.project && !route.milestone}
                      className="h-11 text-[15px]"
                      onClick={() => setScope({})}
                    />
                    <ProjectTree
                      graph={work.graph}
                      touch
                      selectedProject={route.project}
                      selectedMilestone={route.milestone}
                      create={create}
                      chooseProject={id => openProject(id)}
                      chooseMilestone={(id, m) => openProject(id, "work", m)}
                      inspectNode={(n) => {
                        setSheet("");
                        inspect(n);
                      }}
                    />
                    <OrphanMilestones milestones={orphanMilestones} selected={route.milestone} create={create}
                      choose={id => setScope({ milestone: route.milestone === id ? "" : id })} />
                  </SheetBody>
                </SheetContent>
              </Sheet>
              <Sheet open={sheet === "more"} onOpenChange={(o) => !o && setSheet("")}>
                <SheetContent side="bottom" aria-describedby="more-desc">
                  <SheetHeader>
                    <SheetTitle>More</SheetTitle>
                    <SheetDescription id="more-desc" className="flex items-center gap-2">
                      <ConnectionDot status={status} label /> · {client.space}
                    </SheetDescription>
                  </SheetHeader>
                  <SheetBody className="grid gap-0.5">
                    <NavItem
                      icon={<GitPullRequest />}
                      label="Releases & Milestones"
                      active={view?.name === "releases"}
                      className="h-11 text-[15px]"
                      onClick={() => go({ name: "releases" })}
                    />
                    <NavItem icon={<Activity />} label="Activity" active={view?.name === "activity"} onClick={() => go({name: "activity"})} />
                    {plugins.includes("plug.agents") && <NavItem icon={<Bot />} label="Agents" active={view?.name === "agents"} onClick={() => go({name: "agents"})} />}
                    {plugins.includes("plug.subscriptions") && <NavItem icon={<Workflow />} label="Automations" active={view?.name === "automations"} onClick={() => go({name: "automations"})} />}
                    {plugins.includes("plug.schedules") && <NavItem icon={<CalendarClock />} label="Schedules" active={view?.name === "schedules"} onClick={() => go({name: "schedules"})} />}
                    <GroupLabel>Workspace tools</GroupLabel>
                    {workspaceTools(true)}
                    {(spaces.length > 1 || openSpaces) && (
                      <>
                        <GroupLabel>Space</GroupLabel>
                        {spacePicker}
                      </>
                    )}
                    <div className="mt-3 border-t border-border pt-3">
                      <Principal
                        node={session.principal_node}
                        id={session.actor!.id}
                        provider={session.actor!.authentication_plugin}
                      />
                    </div>
                  </SheetBody>
                </SheetContent>
              </Sheet>
            </>
          )}
          {step && (
            <PasskeyStepUp
              client={client}
              request={step}
              close={() => setStep(null)}
              done={() => {
                setStep(null);
                refresh.current();
              }}
            />
          )}
        </Workspace.Provider>
      )}
    </div>
  );
}

export default function App() {
  const query = new URLSearchParams(location.search);
  const [discovered, setDiscovered] = useState<string[]>([]);
  const [space, setSpace] = useState(query.get("space") || ""),
    [demo, setDemo] = useState(query.get("demo") === "1"),
    [forceSpaceAuth, setForceSpaceAuth] = useState(false),
    [client, setClient] = useState<PlugClient | null>(null),
    [failure, setFailure] = useState("");
  const offline = useCallback(() => setDemo(true), []);
  const fallbackToSpace = useCallback(() => setForceSpaceAuth(true), []);

  useEffect(() => {
    const syncSpace = () => {
      const params = new URLSearchParams(location.search);
      setSpace(params.get("space") || "");
      setDemo(params.get("demo") === "1");
    };
    window.addEventListener("popstate", syncSpace);
    return () => window.removeEventListener("popstate", syncSpace);
  }, []);

  const inHostHub = !demo && !space && !forceSpaceAuth;

  useEffect(() => {
    if (inHostHub) {
      setClient(null);
      return;
    }
    let active = true;
    setClient(null);
    setFailure("");
    async function connect() {
      if (demo) {
        const { Demo } = await import("./api/demo");
        const id = space || "demo";
        if (active) setClient(new PlugClient(id, new Demo(id)));
        return;
      }
      let id = space || "default";
      try {
        const res = await fetch("/healthz", {
          credentials: "same-origin",
          signal: AbortSignal.timeout(4000),
        });
        if (res.ok) {
          const health = await res.json();
          if (
            Array.isArray(health.spaces) &&
            health.spaces.every((s: unknown) => typeof s === "string")
          ) {
            if (active) setDiscovered(health.spaces);
            if (
              !new URLSearchParams(location.search).has("space") &&
              health.spaces.length &&
              !health.spaces.includes(space)
            )
              id = health.spaces[0];
          }
        }
      } catch {
        /* Auth discovery handles unavailable servers. */
      }
      if (active) setClient(new PlugClient(id));
    }
    connect().catch((e) => {
      if (active) setFailure(String(e));
    });
    return () => {
      active = false;
    };
  }, [space, demo, inHostHub]);

  const switchSpace = useCallback((id: string) => {
    const url = new URL(location.href);
    url.searchParams.set("space", id);
    url.hash = "";
    history.pushState(null, "", url);
    setForceSpaceAuth(false);
    setSpace(id);
  }, []);

  const openSpaces = useCallback(() => {
    const url = new URL(location.href);
    url.searchParams.delete("space");
    url.hash = "";
    history.pushState(null, "", url);
    setForceSpaceAuth(false);
    setSpace("");
  }, []);

  if (inHostHub) {
    return (
      <HostAuthGate offline={offline} fallbackToSpace={fallbackToSpace}>
        {(hostSession, logout) => (
          <SpacesHub
            session={hostSession}
            onSelectSpace={switchSpace}
            onLogout={logout}
          />
        )}
      </HostAuthGate>
    );
  }

  if (!client)
    return (
      <div className="flex h-dvh items-center justify-center text-[13px] text-muted-foreground">
        {failure || "Connecting to Plug…"}
      </div>
    );
  return (
    <AuthGate
      key={client.space + Boolean(client.demo)}
      client={client}
      offline={offline}
      spaces={discovered}
      switchSpace={switchSpace}
      openSpaces={demo ? undefined : openSpaces}
    >
      {(session, logout) => (
        <Shell
          client={client}
          session={session}
          logout={logout}
          switchSpace={switchSpace}
          openSpaces={demo ? undefined : openSpaces}
        />
      )}
    </AuthGate>
  );
}
