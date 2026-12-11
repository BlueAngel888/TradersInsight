import { LocalTime } from "@/components/LocalTime";
import { bridgeAccountKind, bridgeKey, bridgeTerminals, isOnline, type Heartbeat } from "@/lib/bridge";
import { backendMode } from "@/lib/metaapi";
import { redisReady } from "@/lib/redis";
import { requireLogin } from "@/lib/session";

export const dynamic = "force-dynamic";

// Setup and status of the robot (EA) that links MT5 directly, without MetaApi.
export default async function Mt5Page() {
  await requireLogin("/mt5");
  const ready = redisReady();
  let terminals: Heartbeat[] = [];
  let error: string | undefined;
  if (ready)
    try {
      terminals = await bridgeTerminals();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  const now = Date.now();
  return (
    <main className="page">
      <h1>MT5 direct (fără MetaApi)</h1>
      <p>
        Un robot (EA) care rulează în MT5 pe calculatorul tău și vorbește direct cu acest server. Calculatorul trebuie să stea pornit, fără sleep, cu
        MT5 deschis. Mod: <b>{backendMode()}</b>.
      </p>

      <section className="card">
        <h2>Stare</h2>
        {!ready && <p>❌ Lipsește baza Redis. Vercel → proiectul traders-insight-mcp → Storage → Upstash for Redis → Connect.</p>}
        {error && <p>❌ {error}</p>}
        {ready && !error && terminals.length === 0 && <p>Niciun terminal conectat încă.</p>}
        <ul>
          {terminals.map((t) => (
            <li key={t.login}>
              {isOnline(t, now) ? "🟢" : "🔴"} cont <b>{t.login}</b> {t.name && `· ${t.name}`} {t.server && `· ${t.server}`}{" "}
              {t.tradeMode && `· ${bridgeAccountKind(t)}`} · ultimul semnal: {t.at ? <LocalTime iso={new Date(t.at).toISOString()} /> : "demult"}
            </li>
          ))}
        </ul>
      </section>

      <section className="card">
        <h2>Instalare</h2>
        <ol>
          <li>
            Descarcă robotul: <a href="/TradersInsightBridge.mq5" download>TradersInsightBridge.mq5</a>
          </li>
          <li>În MT5: Tools → Options → Expert Advisors → bifează „Allow WebRequest for listed URL” și adaugă adresa acestui site.</li>
          <li>Pune fișierul în MQL5/Experts, compilează-l în MetaEditor și trage-l pe un grafic al contului demo.</li>
          <li>
            La „BridgeKey” lipește cheia de mai jos. <b>Nu o trimite nimănui</b>: cine o are poate da comenzi contului legat.
          </li>
        </ol>
        <p>
          Cheia robotului: <code style={{ userSelect: "all", wordBreak: "break-all" }}>{bridgeKey()}</code>
        </p>
        <p>
          Conturile prop (FundedNext etc.) merg doar cu <code>AllowPropAccount=true</code> în robot. Verifică regulile firmei: FundedNext interzice
          EA-urile fără add-on. Conturile cash și prop rămân doar-citire până pui login-ul în <code>TRADING_LOGINS</code>.
        </p>
      </section>
    </main>
  );
}
