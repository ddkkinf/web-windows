import { useState } from "preact/hooks";
import { LaunchSession } from "./config/catalog";
import { Launcher } from "./components/Launcher";
import { Player } from "./components/Player";

export function App() {
  const [session, setSession] = useState<LaunchSession | null>(null);

  return (
    <div class="app-root">
      {session ? (
        <Player session={session} onExit={() => setSession(null)} />
      ) : (
        <Launcher onLaunch={setSession} />
      )}
    </div>
  );
}
