import { useState, useEffect, useCallback, type FormEvent } from "react";
import {
  LayoutDashboard,
  Mail,
  Users,
  Workflow,
  BarChart3,
  Settings,
  Search,
  ChevronDown,
  Plus,
  ArrowUpRight,
  ArrowRight,
  MoreHorizontal,
  FileText,
  Filter,
  Send,
  Inbox,
  LogOut,
  Menu,
  X,
  Check,
  MousePointer2,
  Eye,
  ChevronRight,
  BookOpen,
  Download,
  Trash2,
  Copy,
  Calendar,
  ExternalLink,
  SlidersHorizontal,
  Upload,
  Tag,
  CheckCircle2,
  AlertCircle,
} from "lucide-react";
import { api, number, date, download, csvCell } from "./api";
import type {
  State,
  Campaign,
  Contact,
  Template,
  Settings as SettingsType,
} from "./types";
import {
  Badge,
  Empty,
  Modal,
  Field,
  EmailView,
  statusLabel,
} from "./components";
import Composer from "./Composer";
import Automations from "./Automations";
import ProviderSettings from "./ProviderSettings";
import QueueControls from "./QueueControls";
import QueueReconciliation from "./QueueReconciliation";
import CampaignReport from "./CampaignReport";
import ContactEditor from "./ContactEditor";
import ConsentManager from "./ConsentManager";

type Page =
  | "dashboard"
  | "campaigns"
  | "contacts"
  | "segments"
  | "templates"
  | "automations"
  | "reports"
  | "inbox"
  | "settings";
const nav = [
  { id: "dashboard", label: "Visão geral", icon: LayoutDashboard },
  { id: "campaigns", label: "Campanhas", icon: Mail },
  { id: "contacts", label: "Contatos", icon: Users },
  { id: "segments", label: "Segmentos", icon: Filter },
  { id: "templates", label: "Modelos de email", icon: FileText },
  { id: "automations", label: "Automações", icon: Workflow },
  { id: "reports", label: "Relatórios", icon: BarChart3 },
] as const;
const blankCampaign = (s: State): Campaign => ({
  id: "",
  created: "",
  name: "",
  subject: "",
  preheader: "",
  senderName: s.settings.senderName,
  senderEmail: s.settings.senderEmail,
  replyTo: s.settings.replyTo,
  audienceMode: "segment",
  audienceName: "",
  audienceEmails: [],
  segment: "",
  blocks: [
    {
      id: crypto.randomUUID(),
      type: "heading",
      content: "Uma novidade para você.",
      url: "",
      color: "#45354d",
    },
    {
      id: crypto.randomUUID(),
      type: "text",
      content:
        "Olá, {{nome}}!\n\nConte sua história. Compartilhe uma boa ideia. Crie uma conexão.",
      url: "",
      color: "#45354d",
    },
  ],
  status: "draft",
  scheduledAt: null,
});

export default function App() {
  const [state, setState] = useState<State | null>(null),
    [loading, setLoading] = useState(true),
    [auth, setAuth] = useState(false),
    [demoAvailable, setDemoAvailable] = useState(false),
    [registrationAvailable, setRegistrationAvailable] = useState(false),
    [page, setPage] = useState<Page>(
      (location.hash.slice(1) as Page) || "dashboard",
    ),
    [menu, setMenu] = useState(false),
    [toast, setToast] = useState(""),
    [error, setError] = useState(""),
    [editor, setEditor] = useState<Campaign | null>(null),
    [globalSearch, setGlobalSearch] = useState("");
  const refresh = useCallback(async () => {
    const data = await api<State>("/state");
    setState(data);
    return data;
  }, []);
  const notify = useCallback((text: string) => {
    setToast(text);
    setTimeout(() => setToast(""), 5000);
  }, []);
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const s = await api("/session");
        if (!live) return;
        setDemoAvailable(s.demoAvailable);
        setRegistrationAvailable(s.registrationAvailable);
        if (
          !s.user &&
          s.demoAvailable &&
          !sessionStorage.getItem("posta_signed_out")
        )
          await api("/auth/demo", "POST", {});
        else if (!s.user) {
          setAuth(true);
          return;
        }
        await refresh();
      } catch (e) {
        if (live) setError((e as Error).message);
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => {
      live = false;
    };
  }, [refresh]);
  useEffect(() => {
    const handler = () => {
      const target = location.hash.slice(1) as Page;
      if (
        nav.some((n) => n.id === target) ||
        ["inbox", "settings"].includes(target)
      )
        setPage(target);
    };
    window.addEventListener("hashchange", handler);
    return () => window.removeEventListener("hashchange", handler);
  }, []);
  useEffect(() => {
    if (!state) return;
    const interval = setInterval(() => {
      if (
        state.campaigns.some((c) =>
          ["queued", "scheduled", "paused"].includes(c.status),
        ) ||
        state.inbox.some((job) => job.status === "processing") ||
        (page === "inbox" &&
          state.inbox.some(
            (job) =>
              job.mode === "ses-test" &&
              job.status === "accepted" &&
              !job.delivery_status,
          ))
      )
        refresh().catch(() => {});
    }, 3000);
    return () => clearInterval(interval);
  }, [state, refresh, page]);
  function go(p: Page) {
    setPage(p);
    location.hash = p;
    setMenu(false);
    setEditor(null);
    setError("");
  }
  async function action(fn: () => Promise<unknown>, message: string) {
    try {
      await fn();
      await refresh();
      notify(message);
    } catch (e) {
      notify((e as Error).message);
    }
  }
  async function logout() {
    await api("/auth/logout", "POST", {});
    sessionStorage.setItem("posta_signed_out", "1");
    setState(null);
    setAuth(true);
    setEditor(null);
  }
  function create(template?: Template) {
    if (!state) return;
    setEditor({
      ...blankCampaign(state),
      ...(template
        ? {
            name: template.name,
            blocks: template.blocks.map((b) => ({
              ...b,
              id: crypto.randomUUID(),
            })),
          }
        : {}),
    });
    setMenu(false);
  }
  if (loading)
    return (
      <div className="boot">
        <div className="brand-mark">
          <Send size={24} />
        </div>
        <h1>Posta</h1>
        <p>Preparando seu workspace…</p>
      </div>
    );
  if (auth || !state)
    return (
      <Auth
        demoAvailable={demoAvailable}
        registrationAvailable={registrationAvailable}
        error={error}
        onDone={async () => {
          sessionStorage.removeItem("posta_signed_out");
          await refresh();
          go("dashboard");
          setAuth(false);
        }}
      />
    );
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Pular para o conteúdo
      </a>
      {menu && (
        <div className="sidebar-overlay" onClick={() => setMenu(false)} />
      )}
      <aside className={`sidebar ${menu ? "open" : ""}`}>
        <a href="#dashboard" onClick={() => go("dashboard")} className="logo">
          <span className="brand-mark">
            <Send size={21} />
          </span>
          posta<span className="logo-dot">.</span>
        </a>
        <button className="workspace" onClick={() => go("settings")}>
          <span className="workspace-icon">
            {state.settings.company.slice(0, 1)}
          </span>
          <span>
            {state.user.workspace}
            <small>
              {state.user.demo
                ? "Workspace de demonstração"
                : "Seu espaço de trabalho"}
            </small>
          </span>
          <ChevronDown size={15} />
        </button>
        <span className="nav-label">SEU MARKETING</span>
        <nav aria-label="Menu principal">
          {nav.map((n) => (
            <button
              key={n.id}
              className={page === n.id && !editor ? "active" : ""}
              onClick={() => go(n.id)}
            >
              <n.icon size={19} />
              {n.label}
              {n.id === "campaigns" && (
                <span className="nav-count">{state.campaigns.length}</span>
              )}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <button className="sidebar-link" onClick={() => go("inbox")}>
            <Inbox size={19} />
            Caixa de teste
            <span className="nav-count">
              {state.inbox.filter((j) => j.mode === "local").length}
            </span>
          </button>
          <div className="workspace-note">
            <span className="note-dot" />
            {state.provider.ready ? "Provedor configurado" : "Verifique o provedor"}
            <p>
              {state.provider.ready
                ? "Revise a campanha e as condições de envio antes de confirmar."
                : "Consulte os requisitos de envio em Configurações."}
            </p>
            <button onClick={() => go("settings")}>
              Configurar workspace <ArrowUpRight size={14} />
            </button>
          </div>
          <button
            className={`sidebar-link ${page === "settings" ? "active" : ""}`}
            onClick={() => go("settings")}
          >
            <Settings size={19} />
            Configurações
          </button>
          <div className="profile">
            <span className="avatar">{state.user.name.slice(0, 1)}</span>
            <div>
              {state.user.name}
              <small>
                {state.user.demo ? "Conta demonstrativa" : state.user.email}
              </small>
            </div>
            <button
              className="icon-btn"
              aria-label="Sair da conta"
              title="Sair da conta"
              onClick={logout}
            >
              <LogOut size={16} />
            </button>
          </div>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <button
            className="icon-btn mobile-menu"
            aria-label="Abrir menu"
            onClick={() => setMenu(true)}
          >
            <Menu size={22} />
          </button>
          <div className="breadcrumb">
            Workspace <ChevronRight size={13} />
            <strong>
              {editor
                ? "Editor de campanha"
                : nav.find((n) => n.id === page)?.label ||
                  (
                    {
                      inbox: "Caixa de teste",
                      settings: "Configurações",
                    } as Record<string, string>
                  )[page]}
            </strong>
          </div>
          <form
            className="global-search"
            onSubmit={(e) => {
              e.preventDefault();
              go("campaigns");
            }}
          >
            <Search size={16} />
            <input
              aria-label="Buscar campanhas"
              placeholder="Buscar campanhas…"
              value={globalSearch}
              onChange={(e) => setGlobalSearch(e.target.value)}
            />
            <kbd>↵</kbd>
          </form>
          <button
            className="help-btn"
            onClick={() =>
              notify(
                "Comece pelos contatos, escolha um modelo e crie sua campanha. Os envios de teste ficam na caixa local.",
              )
            }
            aria-label="Ajuda"
          >
            ?
          </button>
          <span className="top-avatar">{state.user.name[0]}</span>
        </header>
        <main
          id="main-content"
          className={editor ? "main-content composer-main" : "main-content"}
        >
          {error && (
            <div role="alert" className="alert error">
              {error}
              <button
                onClick={() => {
                  setError("");
                  refresh().catch((e) => setError(e.message));
                }}
              >
                Tentar novamente
              </button>
            </div>
          )}
          {editor ? (
            <Composer
              state={state}
              initial={editor}
              refresh={refresh}
              notify={notify}
              onBack={() => {
                setEditor(null);
                go("campaigns");
              }}
            />
          ) : (
            <>
              {page === "dashboard" && (
                <Dashboard
                  state={state}
                  create={() => create()}
                  go={go}
                  edit={setEditor}
                  action={action}
                />
              )}
              {page === "campaigns" && (
                <Campaigns
                  state={state}
                  create={() => create()}
                  edit={setEditor}
                  action={action}
                  query={globalSearch}
                  setQuery={setGlobalSearch}
                />
              )}
              {page === "contacts" && (
                <Contacts state={state} refresh={refresh} notify={notify} />
              )}
              {page === "segments" && (
                <Segments state={state} refresh={refresh} notify={notify} />
              )}
              {page === "templates" && (
                <Templates state={state} create={create} action={action} />
              )}
              {page === "automations" && (
                <Automations state={state} refresh={refresh} notify={notify} />
              )}
              {page === "reports" && <Reports state={state} />}
              {page === "inbox" && <TestInbox state={state} notify={notify} />}
              {page === "settings" && (
                <WorkspaceSettings
                  state={state}
                  refresh={refresh}
                  notify={notify}
                  logout={logout}
                />
              )}
            </>
          )}
        </main>
        <footer className="app-footer">
          <span>Feito para boas conexões.</span>
          <span>
            Posta ·{" "}
            {state.user.demo ? "Dados demonstrativos" : "Workspace privado"}{" "}
            <span className="footer-dot" />
          </span>
        </footer>
      </div>
      {toast && (
        <div className="toast" role="status">
          <CheckCircle2 size={18} />
          {toast}
          <button aria-label="Fechar notificação" onClick={() => setToast("")}>
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  );
}

function Auth({
  demoAvailable,
  registrationAvailable,
  error,
  onDone,
}: {
  demoAvailable: boolean;
  registrationAvailable: boolean;
  error: string;
  onDone: () => Promise<void>;
}) {
  const [register, setRegister] = useState(false),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(error);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setMessage("");
    const data = Object.fromEntries(new FormData(e.currentTarget));
    try {
      await api(register ? "/auth/register" : "/auth/login", "POST", data);
      await onDone();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="auth-layout">
      <div className="auth-story">
        <a className="logo light" href="#">
          posta.
        </a>
        <span className="eyebrow">EMAIL QUE APROXIMA</span>
        <h1>
          Boas conversas
          <br />
          começam com
          <br />
          um bom email<span>.</span>
        </h1>
        <p>
          Seu público, suas ideias e suas campanhas.
          <br />
          Tudo no mesmo lugar.
        </p>
        <div className="auth-art">
          <Mail size={92} strokeWidth={1} />
          <span>hello, world.</span>
        </div>
        <small>Uma plataforma própria. Um jeito seu de se conectar.</small>
      </div>
      <div className="auth-form">
        <span className="eyebrow">BEM-VINDO À POSTA</span>
        <h2>{register ? "Crie seu workspace" : "Bom ter você por aqui."}</h2>
        <p>
          {register
            ? "Um espaço independente para sua empresa."
            : "Entre para continuar suas boas ideias."}
        </p>
        <form onSubmit={submit}>
          {register && (
            <>
              <Field label="Seu nome">
                <input name="name" required minLength={2} autoComplete="name" />
              </Field>
              <Field label="Empresa">
                <input name="company" required minLength={2} />
              </Field>
            </>
          )}
          <Field label="Email">
            <input name="email" type="email" required autoComplete="email" />
          </Field>
          <Field
            label="Senha"
            hint={register ? "Use pelo menos 12 caracteres." : undefined}
          >
            <input
              name="password"
              type="password"
              required
              minLength={register ? 12 : 1}
              autoComplete={register ? "new-password" : "current-password"}
            />
          </Field>
          {message && (
            <div className="alert error" role="alert">
              {message}
            </div>
          )}
          <button className="btn primary full" disabled={busy}>
            {busy ? "Aguarde…" : register ? "Criar conta" : "Entrar"}
            <ArrowRight size={17} />
          </button>
        </form>
        {registrationAvailable && (
          <button
            className="text-button"
            onClick={() => {
              setRegister(!register);
              setMessage("");
            }}
          >
            {register ? "Já tenho uma conta" : "Criar uma conta"}
          </button>
        )}
        {demoAvailable && (
          <>
            <div className="divider-label">ou explore primeiro</div>
            <button
              className="btn full"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await api("/auth/demo", "POST", {});
                  await onDone();
                } catch (e) {
                  setMessage((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Abrir demonstração <ArrowUpRight size={17} />
            </button>
            <small>Contatos fictícios. Nenhum envio externo.</small>
          </>
        )}
      </div>
    </div>
  );
}

function PageHead({
  eyebrow,
  title,
  description,
  action,
}: {
  eyebrow?: string;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="page-head">
      <div>
        {eyebrow && <span className="eyebrow">{eyebrow}</span>}
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {action}
    </div>
  );
}
function countJobs(state: State, status: string, campaign?: string) {
  return state.deliveryStats
    .filter(
      (s) => s.status === status && (!campaign || s.campaign === campaign),
    )
    .reduce((n, s) => n + s.count, 0);
}
function metrics(state: State) {
  const samples = state.campaigns.filter((c) => c.demoMetrics?.sent),
    sent = state.user.demo
      ? samples.reduce((n, c) => n + c.demoMetrics!.sent, 0)
      : countJobs(state, "accepted");
  return {
    sent,
    opens:
      state.user.demo && sent
        ? samples.reduce(
            (n, c) => n + c.demoMetrics!.sent * c.demoMetrics!.opens,
            0,
          ) / sent
        : null,
    clicks:
      state.user.demo && sent
        ? samples.reduce(
            (n, c) => n + c.demoMetrics!.sent * c.demoMetrics!.clicks,
            0,
          ) / sent
        : null,
    contacts: state.contacts.filter((c) => c.status === "subscribed").length,
  };
}
function Metrics({ state }: { state: State }) {
  const m = metrics(state);
  const rows = [
    {
      label: state.user.demo ? "Emails enviados" : "Aceitos pelo provedor",
      value: number(m.sent),
      detail: state.user.demo
        ? "Histórico de exemplo"
        : "Aceitação pelo provedor",
      icon: Send,
      color: "plum",
    },
    {
      label: "Taxa de abertura",
      value:
        m.opens === null ? "—" : `${m.opens.toFixed(1).replace(".", ",")}%`,
      detail: state.user.demo
        ? "Métrica demonstrativa"
        : "Tracking ainda não conectado",
      icon: Eye,
      color: "sage",
    },
    {
      label: "Taxa de cliques",
      value:
        m.clicks === null ? "—" : `${m.clicks.toFixed(1).replace(".", ",")}%`,
      detail: state.user.demo
        ? "Métrica demonstrativa"
        : "Tracking ainda não conectado",
      icon: MousePointer2,
      color: "ochre",
    },
    {
      label: "Contatos inscritos",
      value: number(m.contacts),
      detail: `${state.segments.length} segmentos na sua base`,
      icon: Users,
      color: "blue",
    },
  ];
  return (
    <div className="metrics-grid">
      {rows.map((r) => (
        <div className="metric" key={r.label}>
          <div className="metric-top">
            <span>{r.label}</span>
            <span className={`metric-icon ${r.color}`}>
              <r.icon size={16} />
            </span>
          </div>
          <strong>{r.value}</strong>
          <small>{r.detail}</small>
        </div>
      ))}
    </div>
  );
}
function Dashboard({
  state,
  create,
  go,
  edit,
  action,
}: {
  state: State;
  create: () => void;
  go: (p: Page) => void;
  edit: (c: Campaign) => void;
  action: Action;
}) {
  const [period, setPeriod] = useState("30");
  return (
    <>
      <PageHead
        eyebrow="VAMOS CRIAR BOAS CONEXÕES"
        title={`Olá, ${state.user.name.split(" ")[0]} ☀`}
        description="Uma visão do que acontece entre você e seu público."
        action={
          <button className="btn primary" onClick={create}>
            <Plus size={18} />
            Nova campanha
          </button>
        }
      />
      <div className="welcome-banner">
        <div>
          <span className="eyebrow">SUA MENSAGEM MERECE CHEGAR LÁ</span>
          <h2>
            Menos ruído.
            <br />
            Mais conexão.
          </h2>
          <p>
            Transforme boas ideias em emails que seu público
            <br className="desktop-br" /> vai querer abrir.
          </p>
          <button onClick={create}>
            Criar uma campanha <ArrowRight size={17} />
          </button>
        </div>
        <div className="envelope-art" aria-hidden="true">
          <div className="art-orbit orbit-one" />
          <div className="art-orbit orbit-two" />
          <span className="art-star one">✦</span>
          <span className="art-star two">✦</span>
          <div className="letter-art">
            <span className="letter-stamp">p.</span>
            <span className="letter-line long" />
            <span className="letter-line" />
            <span className="letter-line short" />
            <span className="letter-circle">♥</span>
          </div>
          <div className="envelope-body">
            <div className="envelope-flap" />
          </div>
          <span className="art-label">
            uma boa ideia,
            <br />
            uma nova conexão.
          </span>
        </div>
      </div>
      <div className="section-title">
        <h2>Seu marketing em números</h2>
        <div className="inline">
          <span className="demo-label">
            {state.user.demo ? "Dados de exemplo" : "Dados do workspace"}
          </span>
          <select
            aria-label="Período de desempenho"
            value={period}
            onChange={(e) => setPeriod(e.target.value)}
          >
            <option value="7">Últimos 7 dias</option>
            <option value="30">Últimos 30 dias</option>
            <option value="90">Últimos 90 dias</option>
          </select>
        </div>
      </div>
      <Metrics state={state} />
      <div className="dashboard-middle">
        <section className="panel chart-panel">
          <div className="panel-title">
            <div>
              <h2>Conexões ao longo do tempo</h2>
              <p>
                {state.user.demo
                  ? "Uma amostra de como seu desempenho será exibido."
                  : "Aceitações do provedor e testes locais registrados."}
              </p>
            </div>
            <span className="chart-key">
              <i />{" "}
              {state.user.demo
                ? "Aberturas de exemplo"
                : "Aceitos pelo provedor"}
            </span>
          </div>
          <Chart state={state} days={Number(period)} />
        </section>
        <section className="panel next-panel">
          <span className="small-icon">
            <Workflow size={22} />
          </span>
          <span className="eyebrow">O PRÓXIMO PASSO</span>
          <h2>
            Um bom começo
            <br />
            faz toda a diferença.
          </h2>
          <p>Prepare uma jornada de boas-vindas para quem acaba de chegar.</p>
          <button className="text-link" onClick={() => go("automations")}>
            Explorar automações <ArrowUpRight size={17} />
          </button>
          <div className="mini-flow">
            <span>
              <Users size={15} />
            </span>
            <i />
            <span>
              <Mail size={15} />
            </span>
            <i />
            <span>
              <Check size={15} />
            </span>
          </div>
        </section>
      </div>
      <section className="panel campaign-panel">
        <div className="panel-title">
          <div>
            <h2>Suas campanhas recentes</h2>
            <p>Boas ideias em movimento.</p>
          </div>
          <button className="text-link" onClick={() => go("campaigns")}>
            Ver todas <ArrowRight size={16} />
          </button>
        </div>
        <CampaignTable
          state={state}
          campaigns={state.campaigns.slice(0, 4)}
          edit={edit}
          action={action}
        />
      </section>
      <div className="bottom-tip">
        <span className="tip-icon">
          <BookOpen size={19} />
        </span>
        <div>
          <strong>Não sabe por onde começar?</strong>
          <span>Um bom modelo pode ser o começo de uma ótima campanha.</span>
        </div>
        <button className="text-link" onClick={() => go("templates")}>
          Conhecer os modelos <ArrowUpRight size={16} />
        </button>
      </div>
    </>
  );
}
function Chart({ state, days }: { state: State; days: number }) {
  const data = state.user.demo
    ? days === 7
      ? [14, 22, 18, 36, 25, 47, 42]
      : days === 90
        ? [14, 20, 33, 23, 39, 30, 48, 42, 53, 44, 62, 58]
        : [10, 16, 14, 22, 18, 30, 24, 38, 29, 42, 36, 47]
    : Array.from({ length: 12 }, (_, i) =>
        state.dailyStats
          .filter((d) => {
            const age =
              (Date.now() - Date.parse(d.day + "T12:00:00Z")) / 86400000;
            return (
              age >= 0 &&
              age < days &&
              Math.min(11, Math.floor(((days - age) / days) * 12)) === i
            );
          })
          .reduce((sum, d) => sum + d.count, 0),
      );
  const max = Math.max(1, ...data),
    points = data
      .map(
        (v, i) =>
          `${55 + (i * 605) / (data.length - 1)},${175 - (v / max) * 125}`,
      )
      .join(" ");
  return (
    <div className="chart">
      <svg
        viewBox="0 0 700 220"
        role="img"
        aria-label={
          state.user.demo
            ? `Gráfico demonstrativo para ${days} dias`
            : "Gráfico de aceitações do provedor"
        }
      >
        <defs>
          <linearGradient id="chart-fill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="#bfa7c9" stopOpacity=".3" />
            <stop offset="100%" stopColor="#bfa7c9" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[50, 90, 130, 175].map((y, i) => (
          <g key={y}>
            <line
              x1="45"
              y1={y}
              x2="675"
              y2={y}
              stroke="#ece9e5"
              strokeDasharray="3 5"
            />
            <text x="8" y={y + 4} fill="#75637e" fontSize="10">
              {Math.round(max * (1 - i / 3))}
            </text>
          </g>
        ))}
        <polygon points={`55,175 ${points} 660,175`} fill="url(#chart-fill)" />
        <polyline
          points={points}
          fill="none"
          stroke="#91759f"
          strokeWidth="2.8"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        {data.map((v, i) => (
          <circle
            key={i}
            cx={55 + (i * 605) / (data.length - 1)}
            cy={175 - (v / max) * 125}
            r="3.5"
            fill="#91759f"
          >
            <title>
              {v} {state.user.demo ? "aberturas de exemplo" : "aceitações"}
            </title>
          </circle>
        ))}
        {["Início", "1ª semana", "2ª semana", "3ª semana", "Hoje"].map(
          (t, i) => (
            <text
              x={55 + i * 150}
              y="210"
              textAnchor={i === 4 ? "end" : "start"}
              fontSize="10"
              fill="#75637e"
              key={t}
            >
              {days === 7
                ? ["6 dias atrás", "5 dias", "3 dias", "1 dia", "Hoje"][i]
                : t}
            </text>
          ),
        )}
      </svg>
    </div>
  );
}
type Action = (fn: () => Promise<unknown>, message: string) => Promise<void>;
function CampaignTable({
  state,
  campaigns,
  edit,
  action,
}: {
  state: State;
  campaigns: Campaign[];
  edit: (c: Campaign) => void;
  action: Action;
}) {
  const [rowMenu, setRowMenu] = useState(""),
    [reportItem, setReport] = useState<Campaign | null>(null);
  const report =
    state.campaigns.find((c) => c.id === reportItem?.id) || reportItem;
  if (!campaigns.length)
    return (
      <Empty
        title="Sua próxima boa ideia começa aqui"
        description="Crie uma campanha para compartilhar novidades com seu público."
      />
    );
  return (
    <>
      <div className="table-scroll">
        <table className="campaign-table">
          <thead>
            <tr>
              <th>Campanha</th>
              <th>Status</th>
              <th>Público</th>
              <th>Abertura</th>
              <th>Clique</th>
              <th>
                <span className="sr-only">Ações</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {campaigns.map((c, i) => (
              <tr key={c.id}>
                <td>
                  <button
                    className="campaign-name"
                    onClick={() =>
                      ["draft", "scheduled"].includes(c.status)
                        ? edit(c)
                        : setReport(c)
                    }
                  >
                    <span className={`campaign-thumb thumb-${i % 4}`}>
                      <Mail size={19} strokeWidth={1.6} />
                    </span>
                    <span>
                      <strong>{c.name}</strong>
                      <small>
                        {c.status === "scheduled" && c.scheduledAt
                          ? `Teste local · ${date(c.scheduledAt)}`
                          : c.sentAt
                            ? `${date(c.sentAt)} · Email`
                            : `${date(c.created)} · Email`}
                      </small>
                    </span>
                  </button>
                </td>
                <td>
                  <Badge status={c.status} />
                </td>
                <td>{c.segment || "Todos os contatos"}</td>
                <td>
                  {c.demoMetrics?.sent
                    ? `${c.demoMetrics.opens.toFixed(1).replace(".", ",")}%`
                    : "—"}
                </td>
                <td>
                  {c.demoMetrics?.sent
                    ? `${c.demoMetrics.clicks.toFixed(1).replace(".", ",")}%`
                    : "—"}
                </td>
                <td className="row-actions">
                  <button
                    aria-label={`Opções de ${c.name}`}
                    className="icon-btn"
                    onClick={() => setRowMenu(rowMenu === c.id ? "" : c.id)}
                  >
                    <MoreHorizontal size={19} />
                  </button>
                  {rowMenu === c.id && (
                    <div className="dropdown">
                      <button
                        onClick={() => {
                          action(
                            () =>
                              api(`/campaigns/${c.id}/duplicate`, "POST", {}),
                            "Campanha duplicada.",
                          );
                          setRowMenu("");
                        }}
                      >
                        <Copy size={15} />
                        Duplicar
                      </button>
                      <button
                        onClick={() => {
                          setReport(c);
                          setRowMenu("");
                        }}
                      >
                        <BarChart3 size={15} />
                        Detalhes
                      </button>
                      {["queued", "paused", "scheduled"].includes(c.status) && (
                        <button
                          onClick={() => {
                            setReport(c);
                            setRowMenu("");
                          }}
                        >
                          <SlidersHorizontal size={15} />
                          Controlar fila
                        </button>
                      )}
                      {["draft", "scheduled"].includes(c.status) && (
                        <button
                          onClick={() => {
                            action(
                              () => api(`/campaigns/${c.id}`, "DELETE"),
                              "Rascunho excluído.",
                            );
                            setRowMenu("");
                          }}
                        >
                          <Trash2 size={15} />
                          Excluir rascunho
                        </button>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {report && (
        <Modal title={report.name} onClose={() => setReport(null)}>
          <Badge status={report.status} />
          <p className="muted">Assunto: {report.subject}</p>
          {report.demoMetrics?.sent ? (
            <div className="alert">
              Dados demonstrativos: {number(report.demoMetrics.sent)} envios,{" "}
              {report.demoMetrics.opens}% de abertura,{" "}
              {report.demoMetrics.clicks}% de clique.
            </div>
          ) : null}
          {report.error && <p role="alert">{report.error}</p>}
          <CampaignReport key={report.id} campaignId={report.id} />
          {!report.demoMetrics && <QueueReconciliation key={report.id} campaignId={report.id} user={state.user} />}
          {!report.demoMetrics && (
            <QueueControls
              key={report.id}
              campaign={report}
              state={state}
              action={action}
            />
          )}
          <div className="preview-small">
            <EmailView
              blocks={report.blocks}
              company={report.senderName}
              address={state.settings.address}
            />
          </div>
          <button
            className="btn full"
            onClick={() => {
              action(
                () => api(`/campaigns/${report.id}/duplicate`, "POST", {}),
                "Campanha duplicada.",
              );
              setReport(null);
            }}
          >
            <Copy size={16} />
            Duplicar para editar
          </button>
        </Modal>
      )}
    </>
  );
}
function Campaigns({
  state,
  create,
  edit,
  action,
  query,
  setQuery,
}: {
  state: State;
  create: () => void;
  edit: (c: Campaign) => void;
  action: Action;
  query: string;
  setQuery: (s: string) => void;
}) {
  const [filter, setFilter] = useState("all");
  const campaigns = state.campaigns.filter(
    (c) =>
      (filter === "all" || c.status === filter) &&
      `${c.name} ${c.subject}`.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <>
      <PageHead
        eyebrow="SUAS IDEIAS EM MOVIMENTO"
        title="Campanhas"
        description="Crie, organize e acompanhe cada mensagem."
        action={
          <button className="btn primary" onClick={create}>
            <Plus size={18} />
            Nova campanha
          </button>
        }
      />
      <div className="panel">
        <div className="tabs">
          {[
            ["all", "Todas"],
            ["draft", "Rascunhos"],
            ["scheduled", "Agendadas"],
            ["queued", "Na fila"],
            ["paused", "Pausadas"],
            ["cancelled", "Canceladas"],
            ["sent", "Enviadas"],
            ["simulated", "Simuladas"],
          ].map(([id, label]) => (
            <button
              key={id}
              className={filter === id ? "selected" : ""}
              onClick={() => setFilter(id)}
            >
              {label}
              <span>
                {
                  state.campaigns.filter((c) => id === "all" || c.status === id)
                    .length
                }
              </span>
            </button>
          ))}
        </div>
        <div className="table-toolbar">
          <div className="search-field">
            <Search size={17} />
            <input
              aria-label="Buscar na lista de campanhas"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar pelo nome ou assunto"
            />
          </div>
          <span className="muted">{campaigns.length} campanhas</span>
        </div>
        <CampaignTable
          state={state}
          campaigns={campaigns}
          edit={edit}
          action={action}
        />
      </div>
    </>
  );
}

function Contacts({
  state,
  refresh,
  notify,
}: {
  state: State;
  refresh: () => Promise<State>;
  notify: (s: string) => void;
}) {
  const [query, setQuery] = useState(""),
    [status, setStatus] = useState("all"),
    [modal, setModal] = useState<"add" | "import" | "tags" | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [csv, setCsv] = useState(""),
    [consent, setConsent] = useState(false),
    [result, setResult] = useState<{
      imported: number;
      duplicates: number;
      errors: { line: number; message: string }[];
      requestId: string;
    } | null>(null),
    [selected, setSelected] = useState<Contact | null>(null),
    [editing, setEditing] = useState(false),
    [selection, setSelection] = useState<Record<string, string>>({}),
    [newTag, setNewTag] = useState("");
  const tags = Array.from(
    new Set(
      [
        ...state.contacts.map((c) => c.tag),
        ...state.segments.map((s) => s.tag),
      ].filter(Boolean),
    ),
  ).sort();
  const selectedCount = Object.keys(selection).length;
  function showContact(contact: Contact) {
    setSelected(contact);
    setEditing(false);
  }
  function toggleContact(contact: Contact) {
    setSelection((prior) => {
      const next = { ...prior };
      if (contact.id in next) delete next[contact.id];
      else if (Object.keys(next).length < 1000) next[contact.id] = contact.tag;
      return next;
    });
  }
  async function saveTags(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await api<{ updated: number }>("/contacts/tags", "PATCH", {
        tag: newTag,
        contacts: Object.entries(selection).map(([id, expectedTag]) => ({
          id,
          expectedTag,
        })),
      });
      setSelection({});
      setModal(null);
      await refresh();
      notify(`${number(result.updated)} contatos com tag atualizada.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const contacts = state.contacts.filter(
    (c) =>
      `${c.name} ${c.email} ${c.tag}`
        .toLowerCase()
        .includes(query.toLowerCase()) &&
      (status === "all" || c.status === status),
  );
  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const data = Object.fromEntries(new FormData(e.currentTarget));
    try {
      await api("/contacts", "POST", { ...data, consent });
      await refresh();
      setModal(null);
      notify("Contato adicionado.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function importCsv() {
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const r = await api("/contacts/import", "POST", {
        csv,
        consent,
        tag: "Importados",
      });
      setResult(r);
      await refresh();
      notify(
        r.imported > 0
          ? `${r.imported} contatos importados.`
          : r.errors.length > 0
            ? "Nenhum contato importado. Confira os erros das linhas."
            : "Nenhum contato novo: os emails já existem na base.",
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHead
        eyebrow="PESSOAS, NÃO APENAS ENDEREÇOS"
        title="Seu público"
        description="Cada contato é uma oportunidade de criar uma conexão."
        action={
          <div className="inline">
            <button
              className="btn"
              onClick={() => {
                setModal("import");
                setError("");
                setConsent(false);
                setResult(null);
              }}
            >
              <Upload size={17} />
              Importar CSV
            </button>
            <button
              className="btn primary"
              onClick={() => {
                setModal("add");
                setError("");
                setConsent(false);
              }}
            >
              <Plus size={18} />
              Novo contato
            </button>
          </div>
        }
      />
      <div className="audience-stats">
        <div>
          <span>Todos os contatos</span>
          <strong>{number(state.contacts.length)}</strong>
        </div>
        <div>
          <span>Inscritos</span>
          <strong>
            {number(
              state.contacts.filter((c) => c.status === "subscribed").length,
            )}
          </strong>
        </div>
        <div>
          <span>Inscrições canceladas</span>
          <strong>
            {number(
              state.contacts.filter((c) => c.status === "unsubscribed").length,
            )}
          </strong>
        </div>
      </div>
      <section className="panel">
        <div className="table-toolbar">
          <div className="search-field">
            <Search size={17} />
            <input
              aria-label="Buscar contatos"
              placeholder="Buscar nome, email ou tag"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="inline">
            <select
              aria-label="Filtrar status do contato"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="all">Todos os status</option>
              <option value="subscribed">Inscritos</option>
              <option value="unsubscribed">Cancelados</option>
            </select>
            <button
              className="icon-btn"
              aria-label="Exportar contatos filtrados"
              onClick={() =>
                download(
                  "contatos-posta.csv",
                  "\ufeffnome,email,tag,status\n" +
                    contacts
                      .map((c) =>
                        [c.name, c.email, c.tag, c.status]
                          .map(csvCell)
                          .join(","),
                      )
                      .join("\n"),
                )
              }
            >
              <Download size={19} />
            </button>
          </div>
        </div>
        <div className="contact-selection" aria-label="Seleção de contatos">
          <span>{number(selectedCount)} selecionados (limite de 1.000)</span>
          <button
            className="btn"
            disabled={!contacts.length}
            onClick={() =>
              setSelection(
                Object.fromEntries(
                  contacts.slice(0, 1000).map((c) => [c.id, c.tag]),
                ),
              )
            }
          >
            Selecionar filtrados (até 1.000)
          </button>
          <button
            className="btn"
            disabled={!selectedCount}
            onClick={() => setSelection({})}
          >
            Limpar seleção
          </button>
          <button
            className="btn"
            onClick={async () => {
              try {
                await refresh();
                setSelection({});
                notify("Lista atualizada; selecione os contatos novamente.");
              } catch (e) {
                notify((e as Error).message);
              }
            }}
          >
            Atualizar lista
          </button>
          <button
            className="btn primary"
            disabled={!selectedCount}
            onClick={() => {
              setModal("tags");
              setError("");
              setNewTag("");
            }}
          >
            Alterar tag dos selecionados
          </button>
        </div>
        {contacts.length ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>
                    <span className="sr-only">Selecionar contato</span>
                  </th>
                  <th>Contato</th>
                  <th>Status</th>
                  <th>Tag</th>
                  <th>Origem</th>
                  <th>Adicionado em</th>
                  <th>
                    <span className="sr-only">Ações</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {contacts.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Selecionar ${c.email}`}
                        checked={c.id in selection}
                        disabled={!(c.id in selection) && selectedCount >= 1000}
                        onChange={() => toggleContact(c)}
                      />
                    </td>
                    <td>
                      <button
                        className="contact-name"
                        onClick={() => showContact(c)}
                      >
                        <span className="contact-avatar">
                          {c.name
                            .split(" ")
                            .slice(0, 2)
                            .map((s) => s[0])
                            .join("")}
                        </span>
                        <span>
                          <strong>{c.name}</strong>
                          <small>{c.email}</small>
                        </span>
                      </button>
                    </td>
                    <td>
                      <span
                        className={`badge ${c.status === "subscribed" ? "sent" : "draft"}`}
                      >
                        <span />
                        {c.status === "subscribed" ? "Inscrito" : "Cancelado"}
                      </span>
                    </td>
                    <td>
                      {c.tag && <span className="tag-pill">{c.tag}</span>}
                    </td>
                    <td>{c.source}</td>
                    <td>{date(c.created)}</td>
                    <td>
                      <button
                        className="icon-btn"
                        aria-label={`Detalhes de ${c.name}`}
                        onClick={() => showContact(c)}
                      >
                        <MoreHorizontal size={19} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            title="Nenhum contato por aqui"
            description="Adicione seu primeiro contato ou ajuste os filtros."
          />
        )}
        <div className="table-foot">
          {contacts.length} contatos · Cancelados são sempre excluídos dos
          envios.
        </div>
      </section>
      {(modal === "add" || modal === "import") && (
        <Modal
          title={modal === "add" ? "Adicionar contato" : "Importar sua base"}
          onClose={() => setModal(null)}
        >
          {modal === "add" ? (
            <form onSubmit={add}>
              <Field label="Nome">
                <input name="name" required />
              </Field>
              <Field label="Email">
                <input name="email" type="email" required />
              </Field>
              <Field label="Tag">
                <input
                  name="tag"
                  placeholder="Ex.: Newsletter"
                  list="existing-tags"
                />
                <datalist id="existing-tags">
                  {Array.from(new Set(state.contacts.map((c) => c.tag))).map(
                    (t) => (
                      <option key={t} value={t} />
                    ),
                  )}
                </datalist>
              </Field>
              <label className="checkbox-line">
                <input
                  type="checkbox"
                  checked={consent}
                  onChange={(e) => setConsent(e.target.checked)}
                  required
                />
                Este contato autorizou receber nossos emails.
              </label>
              {error && (
                <p className="form-error" role="alert">
                  {error}
                </p>
              )}
              <button className="btn primary full" disabled={busy}>
                {busy ? "Salvando…" : "Adicionar contato"}
              </button>
            </form>
          ) : (
            <>
              <p className="muted">
                Use as colunas <strong>Nome ou Nome completo</strong> e{" "}
                <strong>Email ou E-mail</strong>. Tag é opcional. Aceitamos CSV
                com vírgula, ponto e vírgula ou tabulação, até 15.000 contatos.
              </p>
              <button
                className="text-link"
                onClick={() =>
                  download(
                    "modelo-contatos.csv",
                    "nome,email,tag\nAna Exemplo,ana@example.com,Newsletter",
                  )
                }
              >
                Baixar exemplo de CSV <Download size={15} />
              </button>
              <label className="upload-zone">
                <Upload size={25} />
                <strong>Escolher arquivo CSV</strong>
                <small>Ou cole o conteúdo abaixo</small>
                <input
                  type="file"
                  accept=".csv,text/csv"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    setError("");
                    setResult(null);
                    setCsv("");
                    if (!/\.csv$/i.test(file.name)) {
                      setError(
                        "No Excel, salve a planilha como CSV UTF-8 antes de importar.",
                      );
                      return;
                    }
                    if (file.size > 1500000) {
                      setError("Arquivo maior que 1,5 MB.");
                      return;
                    }
                    try {
                      setCsv(await file.text());
                    } catch {
                      setError(
                        "Não foi possível ler o arquivo. Selecione o CSV novamente.",
                      );
                    }
                  }}
                />
              </label>
              <Field label="Conteúdo do CSV">
                <textarea
                  rows={5}
                  value={csv}
                  onChange={(e) => {
                    setCsv(e.target.value);
                    setResult(null);
                    setError("");
                  }}
                  placeholder="nome,email,tag"
                />
              </Field>
              <label className="checkbox-line">
                <input
                  type="checkbox"
                  checked={consent}
                  onChange={(e) => setConsent(e.target.checked)}
                />
                Todos os contatos deste arquivo autorizaram o recebimento de
                emails.
              </label>
              {error && (
                <p className="form-error" role="alert">
                  {error}
                </p>
              )}
              {result && (
                <div
                  style={{ display: "block", overflowWrap: "anywhere" }}
                  className={`alert ${result.errors.length > 0 ? "error" : result.imported > 0 ? "success" : "info"}`}
                  role="status"
                >
                  <strong>
                    {result.imported} importados · {result.duplicates}{" "}
                    duplicados
                    {result.errors.length > 0 &&
                      ` · ${result.errors.length} ${result.errors.length === 1 ? "linha" : "linhas"} com erro`}
                  </strong>
                  {result.imported === 0 && (
                    <p>Nenhum contato novo foi importado.</p>
                  )}
                  {result.errors.map((e) => (
                    <p key={e.line}>
                      Linha {e.line}: {e.message}
                    </p>
                  ))}
                  <small>Referência para suporte: {result.requestId}</small>
                </div>
              )}
              <button
                className="btn primary full"
                disabled={!csv || !consent || busy}
                onClick={importCsv}
              >
                {busy ? "Importando…" : "Importar contatos"}
              </button>
            </>
          )}
        </Modal>
      )}
      {modal === "tags" && (
        <Modal
          title="Alterar tags em lote"
          onClose={() => {
            if (!busy) setModal(null);
          }}
        >
          <form onSubmit={saveTags}>
            <p>
              A alteração será aplicada aos {number(selectedCount)} contatos
              selecionados, inclusive aos que estão fora do filtro visível.
            </p>
            <Field
              label="Nova tag dos selecionados"
              hint="Deixe vazio para remover a tag de todos os selecionados."
            >
              <input
                value={newTag}
                maxLength={80}
                onChange={(e) => setNewTag(e.target.value)}
                list="bulk-contact-tags"
              />
              <datalist id="bulk-contact-tags">
                {tags.map((tag) => (
                  <option key={tag} value={tag} />
                ))}
              </datalist>
            </Field>
            <div className="alert">
              A tag substitui a anterior. Consentimento, cancelamentos, origem e
              histórico serão preservados. Filas já criadas não mudam de
              público. Se alguma tag mudou desde a seleção, a operação inteira
              será recusada.
            </div>
            {error && <p role="alert">{error}</p>}
            <div className="inline">
              <button className="btn primary" disabled={busy || !selectedCount}>
                {busy ? "Salvando…" : "Aplicar tag"}
              </button>
              <button
                className="btn"
                type="button"
                disabled={busy}
                onClick={() => setModal(null)}
              >
                Voltar
              </button>
            </div>
          </form>
        </Modal>
      )}
      {selected && (
        <Modal title={selected.name} onClose={() => setSelected(null)}>
          {editing ? (
            <ContactEditor
              key={JSON.stringify([selected.id, selected.name, selected.tag])}
              contact={selected}
              tags={tags}
              onCancel={() => setEditing(false)}
              onReload={async () => {
                const fresh = await refresh();
                const contact = fresh.contacts.find(
                  (c) => c.id === selected.id,
                );
                if (!contact)
                  throw new Error(
                    "Contato não encontrado. Feche os detalhes e confira a lista.",
                  );
                setSelected(contact);
              }}
              onSaved={async (contact) => {
                await refresh();
                setSelected(contact);
                setEditing(false);
                notify(
                  "Contato atualizado; consentimento e supressões preservados.",
                );
              }}
            />
          ) : (
            <>
              <p>{selected.email}</p>
              <dl className="details">
                <dt>Tag</dt>
                <dd>{selected.tag || "Sem tag"}</dd>
                <dt>Origem</dt>
                <dd>{selected.source}</dd>
                <dt>Sinal de consentimento no cadastro</dt>
                <dd>{selected.consent ? "Sim" : "Não"}</dd>
                <dt>Status</dt>
                <dd>
                  {selected.status === "subscribed" ? "Inscrito" : "Cancelado"}
                </dd>
              </dl>
              <ConsentManager key={selected.id} contact={selected} user={state.user} />
              <div className="alert">
                Cancelar ou excluir mantém uma supressão para impedir novos
                envios após reimportação.
              </div>
              <div className="inline">
                <button
                  className="btn primary"
                  onClick={() => setEditing(true)}
                >
                  Editar nome e tag
                </button>
                {selected.status === "subscribed" && (
                  <button
                    className="btn"
                    onClick={async () => {
                      try {
                        await api(`/contacts/${selected.id}`, "PATCH", {
                          status: "unsubscribed",
                        });
                        await refresh();
                        setSelected(null);
                        notify("Inscrição cancelada.");
                      } catch (e) {
                        notify((e as Error).message);
                      }
                    }}
                  >
                    Cancelar inscrição
                  </button>
                )}
                <button
                  className="btn danger"
                  onClick={async () => {
                    try {
                      await api(`/contacts/${selected.id}`, "DELETE");
                      await refresh();
                      setSelected(null);
                      notify("Contato excluído; supressão preservada.");
                    } catch (e) {
                      notify((e as Error).message);
                    }
                  }}
                >
                  <Trash2 size={16} />
                  Excluir contato
                </button>
              </div>
            </>
          )}
        </Modal>
      )}
    </>
  );
}
function Segments({
  state,
  refresh,
  notify,
}: {
  state: State;
  refresh: () => Promise<State>;
  notify: (s: string) => void;
}) {
  const [modal, setModal] = useState(false),
    [error, setError] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <>
      <PageHead
        eyebrow="A MENSAGEM CERTA PARA CADA PESSOA"
        title="Segmentos"
        description="Organize seu público por interesses e envie com intenção."
        action={
          <button
            className="btn primary"
            onClick={() => {
              setModal(true);
              setError("");
            }}
          >
            <Plus size={18} />
            Criar segmento
          </button>
        }
      />
      <div className="segment-grid">
        {state.segments.map((s) => (
          <section className="panel segment-card" key={s.id}>
            <span className="segment-icon">
              <Users size={24} />
            </span>
            <button
              className="icon-btn segment-delete"
              aria-label={`Excluir segmento ${s.name}`}
              onClick={async () => {
                try {
                  await api(`/segments/${s.id}`, "DELETE");
                  await refresh();
                  notify("Segmento excluído.");
                } catch (e) {
                  notify((e as Error).message);
                }
              }}
            >
              <Trash2 size={16} />
            </button>
            <h2>{s.name}</h2>
            <p>
              Tag é <strong>{s.tag}</strong>
            </p>
            <strong className="segment-total">
              {number(
                state.contacts.filter(
                  (c) =>
                    c.tag === s.tag && c.status === "subscribed" && c.consent,
                ).length,
              )}
              <span>contatos elegíveis</span>
            </strong>
            <button className="text-link" onClick={() => setSelected(s.tag)}>
              Ver contatos <ArrowRight size={16} />
            </button>
          </section>
        ))}
      </div>
      {!state.segments.length && (
        <Empty
          title="Encontre os grupos dentro do seu público"
          description="Crie um segmento por tag. A contagem acompanha as mudanças na base."
        />
      )}
      {modal && (
        <Modal title="Criar segmento" onClose={() => setModal(false)}>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const data = Object.fromEntries(new FormData(e.currentTarget));
              try {
                await api("/segments", "POST", data);
                await refresh();
                setModal(false);
                notify("Segmento criado.");
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            <Field label="Nome do segmento">
              <input name="name" required />
            </Field>
            <Field label="Contatos com a tag">
              <input name="tag" required list="segment-tags" />
              <datalist id="segment-tags">
                {Array.from(new Set(state.contacts.map((c) => c.tag))).map(
                  (t) => (
                    <option key={t} value={t} />
                  ),
                )}
              </datalist>
            </Field>
            <div className="alert">
              O segmento se atualiza automaticamente. Apenas contatos inscritos
              com consentimento serão selecionados.
            </div>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <button className="btn primary full">Criar segmento</button>
          </form>
        </Modal>
      )}
      {selected && (
        <Modal
          title={`Contatos · ${selected}`}
          onClose={() => setSelected(null)}
        >
          {state.contacts
            .filter(
              (c) =>
                c.tag === selected && c.status === "subscribed" && c.consent,
            )
            .map((c) => (
              <div key={c.id} className="segment-contact">
                <strong>{c.name}</strong>
                <span>{c.email}</span>
              </div>
            ))}
        </Modal>
      )}
    </>
  );
}
function Templates({
  state,
  create,
  action,
}: {
  state: State;
  create: (t?: Template) => void;
  action: Action;
}) {
  const [preview, setPreview] = useState<Template | null>(null),
    [query, setQuery] = useState("");
  const templates = state.templates.filter((t) =>
    `${t.name} ${t.category}`.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <>
      <PageHead
        eyebrow="UM COMEÇO PARA SUA PRÓXIMA IDEIA"
        title="Modelos de email"
        description="Escolha um ponto de partida e dê o seu toque."
        action={
          <button className="btn primary" onClick={() => create()}>
            <Plus size={18} />
            Começar do zero
          </button>
        }
      />
      <div className="template-toolbar">
        <span>{templates.length} modelos disponíveis</span>
        <div className="search-field">
          <Search size={17} />
          <input
            aria-label="Buscar modelos"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar modelo"
          />
        </div>
      </div>
      <div className="template-grid">
        {templates.map((t) => (
          <section className="template-card" key={t.id}>
            <button
              className="template-preview"
              style={{ background: t.accent }}
              aria-label={`Visualizar ${t.name}`}
              onClick={() => setPreview(t)}
            >
              <div className="template-mini">
                <span>POSTA STUDIO</span>
                <div
                  className="template-mini-art"
                  style={{ background: t.accent }}
                >
                  <Mail size={32} strokeWidth={1.3} />
                </div>
                <h3>{t.blocks.find((b) => b.type === "heading")?.content}</h3>
                <i />
                <i />
                <i className="short" />
                <b style={{ background: "#45354d" }}>DESCUBRA MAIS</b>
              </div>
              <span className="preview-hover">
                <Eye size={17} />
                Visualizar
              </span>
            </button>
            <div className="template-info">
              <span className="eyebrow">{t.category}</span>
              <h2>{t.name}</h2>
              <button className="text-link" onClick={() => create(t)}>
                Usar modelo <ArrowUpRight size={16} />
              </button>
            </div>
          </section>
        ))}
      </div>
      {!templates.length && (
        <Empty
          title="Nenhum modelo encontrado"
          description="Crie uma campanha e salve seu conteúdo como modelo reutilizável."
        />
      )}
      {preview && (
        <Modal title={preview.name} onClose={() => setPreview(null)}>
          <div className="preview-small">
            <EmailView blocks={preview.blocks} />
          </div>
          <div className="inline">
            <button className="btn primary" onClick={() => create(preview)}>
              Usar este modelo <ArrowRight size={17} />
            </button>
            <button
              className="icon-btn"
              aria-label="Excluir modelo"
              onClick={() => {
                action(
                  () => api(`/templates/${preview.id}`, "DELETE"),
                  "Modelo excluído.",
                );
                setPreview(null);
              }}
            >
              <Trash2 size={17} />
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
function Reports({ state }: { state: State }) {
  const [days, setDays] = useState(30);
  const csv = [
    "campanha,status,aceitos_provedor,simulados",
    ...state.campaigns.map(
      (c) =>
        `${csvCell(c.name)},${c.status},${countJobs(state, "accepted", c.id)},${countJobs(state, "simulated", c.id)}`,
    ),
  ].join("\n");
  return (
    <>
      <PageHead
        eyebrow="ENTENDA CADA CONEXÃO"
        title="Relatórios"
        description="Acompanhe o desempenho e encontre o próximo passo."
        action={
          <button
            className="btn"
            onClick={() => download("relatorio-posta.csv", csv)}
          >
            <Download size={17} />
            Exportar relatório
          </button>
        }
      />
      {state.user.demo && (
        <div className="alert">
          <AlertCircle size={17} />
          Aberturas e cliques abaixo são demonstrativos. A exportação usa
          somente registros reais do workspace.
        </div>
      )}
      <Metrics state={state} />
      <section className="panel chart-panel reports-chart">
        <div className="panel-title">
          <div>
            <h2>Desempenho das campanhas</h2>
            <p>
              {state.user.demo
                ? "Visualização com dados de exemplo."
                : "Eventos de envio registrados nesta instalação."}
            </p>
          </div>
          <select
            aria-label="Período do relatório"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            <option value="7">7 dias</option>
            <option value="30">30 dias</option>
            <option value="90">90 dias</option>
          </select>
        </div>
        <Chart state={state} days={days} />
      </section>
      <section className="panel">
        <div className="panel-title">
          <h2>Registro de processamento</h2>
        </div>
        <div className="delivery-metrics">
          {[
            ["Simulados localmente", countJobs(state, "simulated")],
            ["Aceitos pelo provedor", countJobs(state, "accepted")],
            ["Falhas para revisar", countJobs(state, "failed")],
            ["Contatos suprimidos", countJobs(state, "suppressed")],
            [
              "Entregues ao servidor de destino",
              state.feedbackStats?.find((x) => x.status === "delivered")
                ?.count || 0,
            ],
            [
              "Devoluções",
              state.feedbackStats?.find((x) => x.status === "bounced")?.count ||
                0,
            ],
            [
              "Reclamações",
              state.feedbackStats?.find((x) => x.status === "complained")
                ?.count || 0,
            ],
          ].map(([label, value]) => (
            <div key={label}>
              <span>{label}</span>
              <strong>{value}</strong>
            </div>
          ))}
        </div>
        <div className="table-foot">
          Aceitação não comprova chegada à caixa de entrada. Entrega ao servidor
          de destino, devoluções e reclamações são registradas quando os eventos
          SES/SNS estão conectados. Aberturas e cliques ainda não são
          rastreados.
        </div>
      </section>
    </>
  );
}
function TestInbox({
  state,
  notify,
}: {
  state: State;
  notify: (s: string) => void;
}) {
  const [preview, setPreview] = useState<{
    html: string;
    subject: string;
    email: string;
  } | null>(null);
  return (
    <>
      <PageHead
        eyebrow="EXPERIMENTE ANTES DE ENVIAR"
        title="Caixa de teste"
        description="Prévias locais e testes de envio. Cada mensagem informa sua aceitação e entrega quando confirmada pelo SES. Histórico limitado às 500 mensagens mais recentes."
      />
      <section className="panel">
        {state.inbox.length ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Mensagem</th>
                  <th>Destinatário</th>
                  <th>Status</th>
                  <th>Data</th>
                </tr>
              </thead>
              <tbody>
                {state.inbox.map((j) => (
                  <tr key={j.id}>
                    <td>
                      <button
                        className="text-button"
                        onClick={async () => {
                          try {
                            setPreview(await api(`/inbox/${j.id}`));
                          } catch (e) {
                            notify((e as Error).message);
                          }
                        }}
                      >
                        {j.subject}
                      </button>
                      {j.error && (
                        <small className="form-error">{j.error}</small>
                      )}
                    </td>
                    <td>{j.email}</td>
                    <td>
                      <Badge status={j.status} />
                      {j.delivery_status && (
                        <Badge status={j.delivery_status} />
                      )}
                    </td>
                    <td>{date(j.created)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            title="Sua caixa de teste está pronta"
            description="No editor, salve uma prévia ou simule sua campanha para ver os emails aqui."
          />
        )}
      </section>
      {preview && (
        <Modal title={preview.subject} onClose={() => setPreview(null)} wide>
          <p className="muted">
            Para: {preview.email} · HTML renderizado no servidor
          </p>
          <iframe
            className="email-iframe"
            title="Prévia da mensagem"
            sandbox=""
            srcDoc={preview.html}
          />
        </Modal>
      )}
    </>
  );
}
function WorkspaceSettings({
  state,
  refresh,
  notify,
  logout,
}: {
  state: State;
  refresh: () => Promise<State>;
  notify: (s: string) => void;
  logout: () => void;
}) {
  const [settings, setSettings] = useState<SettingsType>(state.settings),
    [busy, setBusy] = useState(false);
  return (
    <>
      <PageHead
        eyebrow="DO SEU JEITO"
        title="Configurações"
        description="A identidade e os detalhes do seu workspace."
      />
      <div className="settings-grid">
        <section className="panel settings-panel">
          <h2>Empresa e remetente</h2>
          <p>Esses dados aparecem no rodapé dos seus emails.</p>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              try {
                await api("/settings", "PUT", settings);
                await refresh();
                notify("Configurações salvas.");
              } catch (e) {
                notify((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {(
              [
                ["company", "Nome da empresa"],
                ["address", "Endereço postal"],
                ["senderName", "Nome do remetente"],
                ["senderEmail", "Email do remetente"],
                ["replyTo", "Email de resposta"],
              ] as const
            ).map(([key, label]) => (
              <Field label={label} key={key}>
                <input
                  type={
                    key.includes("Email") || key === "replyTo"
                      ? "email"
                      : "text"
                  }
                  required={key === "company"}
                  placeholder={
                    key === "address"
                      ? "Rua, número, cidade, estado e CEP"
                      : undefined
                  }
                  value={settings[key]}
                  onChange={(e) =>
                    setSettings({ ...settings, [key]: e.target.value })
                  }
                />
              </Field>
            ))}
            <p className="muted">
              Endereço postal é o endereço físico da empresa exibido no rodapé
              dos emails.
            </p>
            <button className="btn primary" disabled={busy}>
              {busy ? "Salvando…" : "Salvar configurações"}
            </button>
          </form>
        </section>
        <div>
          <ProviderSettings state={state} refresh={refresh} notify={notify} />
          <section className="panel settings-panel">
            <h2>Sua conta</h2>
            <p>
              {state.user.name}
              <br />
              {state.user.email}
            </p>
            <button className="btn" onClick={logout}>
              <LogOut size={16} />
              Sair da conta
            </button>
          </section>
          <section className="panel settings-panel">
            <h2>Sobre esta versão</h2>
            <p>
              Plataforma própria, desenvolvida a partir de análise funcional das
              referências públicas.
            </p>
            <a
              href="https://help.brevo.com/hc/en-us/articles/4413566705298-Create-and-send-an-email-campaign"
              target="_blank"
              rel="noreferrer"
              className="text-link"
            >
              Referência Brevo <ExternalLink size={14} />
            </a>
            <a
              href="https://mailchimp.com/help/getting-started-with-mailchimp/"
              target="_blank"
              rel="noreferrer"
              className="text-link"
            >
              Referência Mailchimp <ExternalLink size={14} />
            </a>
          </section>
        </div>
      </div>
    </>
  );
}
