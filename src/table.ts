import { randomInt, randomUUID } from "node:crypto";
import { Game, allowed, type State } from "./rules/game.js";
import { ask, suggested, fallback } from "./model.js";
import { deck } from "./rules/cards.js";

export interface Settings {
  seats: (string | { userId: string })[];
  names?: (string | null)[];
  aiModel?: string;
  levels?: string[];
  levelTeam?: number;
  firstLeader?: number;
  clockSeconds?: number;
  botDelayMs?: number;
  deck?: string[];
  displayName?: string;
}
type Timeout = { seat: number; action: string };
export interface View extends State {
  type: "state";
  tableId: string;
  matchId: string;
  seat: number;
  hand: string[];
  cardsLeft: number[];
  timeout: Timeout | null;
  remainingMs: number;
  clockSeconds: number;
  eligible: string[];
  displayName?: string;
}
function shuffle() {
  const cards = deck();
  for (let i = cards.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}

export interface Snapshot {
  id: string;
  matchId: string;
  ratingChanges?: { userId: string; before: number; after: number }[];
  settings: Settings;
  manual: boolean;
  tokens: (string | null)[];
  game: Game;
  nextDeck?: string[];
  timeout: Timeout | null;
}
export class Table {
  readonly listeners = new Map<number, (state: View) => void>();
  private timers = new Map<number, NodeJS.Timeout>();
  private deadline = 0;
  private tail = Promise.resolve();
  private stopped = false;
  static initial(settings: Settings, manual: boolean): Snapshot {
    const game = new Game(settings.levels, settings.levelTeam);
    if (!manual) game.start(shuffle(), randomInt(4));
    return {
      settings,
      manual,
      id: randomUUID(),
      matchId: randomUUID(),
      tokens: settings.seats.map((kind) =>
        kind === "bot" || kind === "model" ? null : randomUUID(),
      ),
      game,
      nextDeck: settings.deck,
      timeout: null,
    };
  }
  constructor(
    private current: Snapshot,
    private save: (next: Snapshot) => Promise<void | boolean>,
  ) {
    current.game = Object.assign(new Game(), current.game);
  }
  get id() {
    return this.current.id;
  }
  get matchId() {
    return this.current.matchId;
  }
  get tokens() {
    return this.current.tokens;
  }
  get manual() {
    return this.current.manual;
  }
  private get settings() {
    return this.current.settings;
  }
  private get clock() {
    return this.settings.clockSeconds ?? 30;
  }
  private get game() {
    return this.current.game;
  }
  // Serialize writes per table. Readers only see the last committed version.
  private enqueue<T>(operation: (next: Snapshot) => Promise<T>) {
    const job = this.tail.then(() => {
      const next = structuredClone(this.current);
      next.game = Object.assign(new Game(), next.game);
      return operation(next);
    });
    this.tail = job.then(
      () => {},
      (err) => console.error(err),
    );
    return job;
  }
  setDeck(deck: string[]) {
    return this.enqueue(async (next) => {
      next.nextDeck = deck;
      if ((await this.save(next)) === false) return;
      this.current = next;
    });
  }
  start() {
    return this.enqueue(async (next) => {
      if (!["waiting", "handOver"].includes(next.game.state.phase))
        return false;
      next.game.start(
        next.nextDeck ?? shuffle(),
        this.settings.firstLeader ?? randomInt(4),
      );
      delete next.nextDeck;
      next.timeout = null;
      if ((await this.save(next)) === false) return;
      this.current = next;
      this.changed();
      return true;
    });
  }
  resume() {
    this.current.timeout = null;
    this.changed();
  }
  view(seat: number): View {
    const s = this.game.state,
      hand = this.game.hands[seat];
    const giving = s.phase === "tribute" || s.phase === "returnTribute";
    return {
      ...s,
      type: "state",
      tableId: this.id,
      matchId: this.matchId,
      seat,
      hand,
      cardsLeft: this.game.hands.map((h) => h.length),
      timeout: this.current.timeout,
      clockSeconds: this.clock,
      remainingMs: Math.max(0, this.deadline - Date.now()),
      eligible:
        giving && s.pending.includes(seat)
          ? allowed(hand, s.handLevel!, s.phase === "returnTribute")
          : [],
      displayName: this.settings.names?.[seat] ?? this.settings.displayName,
    };
  }

  receive(
    seat: number,
    action: unknown,
    timeout: Timeout | null = null,
    timer?: NodeJS.Timeout,
  ) {
    return this.enqueue(async (next) => {
      if (timer && this.timers.get(seat) !== timer) return;
      const before = next.game.state.phase;
      if (timeout?.action !== "wait") {
        const code = next.game.act(seat, action);
        if (code) return code;
      }
      next.timeout = timeout;
      if ((await this.save(next)) === false) return;
      this.current = next;
      const same =
        (before === "tribute" || before === "returnTribute") &&
        before === next.game.state.phase;
      if (same) {
        clearTimeout(this.timers.get(seat));
        this.timers.delete(seat);
      }
      this.changed(same || timeout?.action === "wait");
    });
  }
  stop() {
    this.stopped = true;
    this.clear();
    return this.tail;
  }
  private clear() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
  private changed(continueClock = false) {
    if (this.stopped) return;
    const s = this.game.state;
    if (!continueClock) {
      this.clear();
      this.deadline = s.pending.length ? Date.now() + 1000 * this.clock : 0;
    }
    for (const [seat, send] of this.listeners) send(this.view(seat));
    if (s.phase === "handOver" && !this.manual)
      this.timers.set(
        -1,
        setTimeout(() => this.start(), 5000),
      );
    for (const seat of s.pending) {
      if (this.timers.has(seat)) continue;
      const bot = !this.tokens[seat];
      const delay = bot
        ? Math.min(this.settings.botDelayMs ?? 800, this.clock * 1000)
        : this.clock * 1000;
      this.timers.set(
        seat,
        setTimeout(() => this.automate(this.view(seat), bot), delay),
      );
    }
  }
  // Automated seats see the same projection as connected players and submit
  // messages to the same validator. A waiting leader has no synthetic play.
  private async automate(v: View, bot: boolean) {
    const { seat, phase } = v;
    if (phase === "play" && !bot && !v.trick.top) {
      void this.receive(
        seat,
        null,
        { seat, action: "wait" },
        this.timers.get(seat),
      );
      return;
    }
    const timer = this.timers.get(seat);
    if (this.settings.seats[seat] === "model") {
      const answer = await ask(
        this.settings.aiModel ?? process.env.AI_MODEL ?? "",
        v,
      );
      if (
        answer &&
        Date.now() < this.deadline &&
        !(await this.receive(seat, answer, null, timer))
      )
        return;
      const action = fallback(v);
      await this.receive(
        seat,
        action,
        v.phase === "play" && !v.trick.top
          ? null
          : { seat, action: action.type },
        timer,
      );
      return;
    }
    const action = bot ? suggested(v) : fallback(v);
    await this.receive(
      seat,
      action,
      bot ? null : { seat, action: action.type },
      timer,
    );
  }
}
