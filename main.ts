// Emberfall Survival — deterministic survival simulation (the grader entrypoint).
// Run: node main.ts
// Writes a deterministic action log to $MAKEFUN_OUTPUT_DIR/action-log.json
// (or ./output/action-log.json when that variable is unset).
// No network, no wall-clock time, no unseeded randomness: the same seed
// always produces the same log, byte for byte.
//
// The simulation is the headless twin of the playable browser game in
// game/: same world rules (day/night, hunger, gathering, building,
// night wolves, health, win/lose), driven by a small deterministic
// policy instead of keyboard input, so the grader can replay it.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SEED = 20261130;
const WORLD_W = 24;
const WORLD_H = 16;
const TICKS_PER_DAY = 240;
const TOTAL_DAYS = 3;
const TOTAL_TICKS = TICKS_PER_DAY * TOTAL_DAYS;
const DAY_TICKS = 150; // ticks 0..149 are day, 150..239 are night
const START_HP = 100;
const START_HUNGER = 100;

// --- Seeded PRNG (mulberry32). The only source of randomness. ---
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Kind = "tree" | "rock" | "berry" | "mushroom";
interface Node_ {
  id: number;
  kind: Kind;
  x: number;
  y: number;
  amount: number;
}
interface Wolf {
  id: number;
  x: number;
  y: number;
  hp: number;
}
interface Tick {
  t: number;
  day: number;
  phase: "day" | "night";
  x: number;
  y: number;
  hp: number;
  hunger: number;
  wood: number;
  stone: number;
  food: number;
  shelter: number;
  campfire: boolean;
  wolves: number;
  action: string;
}
interface GameEvent {
  t: number;
  day: number;
  text: string;
}

const KIND_YIELD: Record<Kind, { item: "wood" | "stone" | "food"; n: number }> = {
  tree: { item: "wood", n: 3 },
  rock: { item: "stone", n: 2 },
  berry: { item: "food", n: 3 },
  mushroom: { item: "food", n: 2 },
};

function dist(ax: number, ay: number, bx: number, by: number): number {
  return Math.abs(ax - bx) + Math.abs(ay - by);
}

function buildWorld(rng: () => number): Node_[] {
  const nodes: Node_[] = [];
  const taken = new Set<string>();
  taken.add("12,8"); // player spawn, kept clear
  const kinds: Kind[] = [
    "tree", "tree", "tree", "tree", "tree", "tree", "tree", "tree",
    "rock", "rock", "rock", "rock", "rock",
    "berry", "berry", "berry", "berry", "berry", "berry",
    "mushroom", "mushroom", "mushroom",
  ];
  let id = 0;
  for (const kind of kinds) {
    for (let tries = 0; tries < 40; tries++) {
      const x = Math.floor(rng() * WORLD_W);
      const y = Math.floor(rng() * WORLD_H);
      const key = `${x},${y}`;
      if (taken.has(key)) continue;
      taken.add(key);
      nodes.push({ id: id++, kind, x, y, amount: kind === "tree" ? 3 : 2 });
      break;
    }
  }
  return nodes;
}

function simulate(): { ticks: Tick[]; events: GameEvent[]; outcome: string; daysSurvived: number } {
  const rng = mulberry32(SEED);
  const nodes = buildWorld(rng);
  let px = 12;
  let py = 8;
  let hp = START_HP;
  let hunger = START_HUNGER;
  let wood = 0;
  let stone = 0;
  let food = 0;
  let shelter = 0;
  let campfire = false;
  let wolves: Wolf[] = [];
  let wolfId = 0;
  let kills = 0;
  let gathered = 0;
  let eaten = 0;
  const ticks: Tick[] = [];
  const events: GameEvent[] = [];
  let outcome = "survived";
  let endTick = TOTAL_TICKS;

  const log = (t: number, text: string) => {
    events.push({ t, day: Math.floor(t / TICKS_PER_DAY) + 1, text });
  };
  log(0, "Dawn of day 1: you wake by the old camp with an axe, an empty pack, and a long night ahead.");
  log(0, `World holds ${nodes.length} resource nodes: trees, rocks, berries and mushrooms.`);

  for (let t = 0; t < TOTAL_TICKS; t++) {
    const day = Math.floor(t / TICKS_PER_DAY) + 1;
    const inDay = t % TICKS_PER_DAY;
    const phase: "day" | "night" = inDay < DAY_TICKS ? "day" : "night";
    let action = "wait";

    // Hunger always drains; faster at night.
    hunger -= phase === "night" ? 0.12 : 0.08;
    if (hunger < 0) hunger = 0;
    if (hunger <= 0) {
      hp -= 0.4;
      action = "starving";
    }
    // Cold at night without a campfire.
    if (phase === "night" && !campfire) {
      hp -= 0.15;
      if (inDay === DAY_TICKS) log(t, `Night ${day} falls cold — no campfire lit.`);
    }
    if (phase === "night" && campfire && inDay === DAY_TICKS) {
      log(t, `Night ${day}: the campfire holds the dark back.`);
    }
    if (inDay === 0 && day > 1) {
      log(t, `Dawn of day ${day}.`);
      // The forest regrows overnight: every node gets a fresh yield.
      for (const n of nodes) n.amount = n.kind === "tree" ? 3 : 2;
      log(t, `New shoots and berries appear across the valley.`);
    }

    // Night wolves spawn at dusk, up to 3, at the map edge nearest the player.
    if (phase === "night" && inDay === DAY_TICKS && wolves.length === 0) {
      const n = Math.min(3, day + 1);
      for (let i = 0; i < n; i++) {
        const edge = Math.floor(rng() * 4);
        const wx = edge === 0 ? 0 : edge === 1 ? WORLD_W - 1 : Math.floor(rng() * WORLD_W);
        const wy = edge === 2 ? 0 : edge === 3 ? WORLD_H - 1 : Math.floor(rng() * WORLD_H);
        wolves.push({ id: wolfId++, x: wx, y: wy, hp: 20 + day * 5 });
      }
      log(t, `${wolves.length} wolves slip out of the dark on night ${day}.`);
    }

    // Wolves chase the player; the player fights back when adjacent.
    if (wolves.length > 0) {
      for (const w of wolves) {
        const d = dist(px, py, w.x, w.y);
        if (d <= 1) {
          w.hp -= shelter > 0 ? 12 : 8;
          hp -= 3;
          action = "fight-wolf";
          if (w.hp <= 0) {
            kills++;
            log(t, `Wolf ${w.id} driven off. (${kills} driven off so far)`);
          }
        } else {
          // Step toward the player, one axis at a time.
          if (w.x !== px) w.x += Math.sign(px - w.x);
          else if (w.y !== py) w.y += Math.sign(py - w.y);
          if (action === "wait") action = "flee-wolf";
        }
      }
      wolves = wolves.filter((w) => w.hp > 0);
    }

    // The deterministic policy: eat, build, then gather what is needed most.
    if (hp > 0 && hunger > 0) {
      if (food > 0 && hunger < 45) {
        food -= 1;
        hunger = Math.min(100, hunger + 28);
        eaten++;
        action = "eat";
      } else if (phase === "day" && inDay >= DAY_TICKS - 12 && !campfire && wood >= 4 && stone >= 2) {
        wood -= 4;
        stone -= 2;
        campfire = true;
        action = "build-campfire";
        log(t, `Campfire built before night ${day} — light and warmth.`);
      } else if (phase === "day" && shelter === 0 && wood >= 8) {
        wood -= 8;
        shelter = 1;
        action = "build-shelter";
        log(t, `Shelter raised on day ${day}. Nights will hurt less now.`);
      } else if (wood >= 20 && stone >= 12 && food >= 12) {
        // Stocked up: rest at camp and save strength for the night.
        action = "rest-at-camp";
      } else {
        // Choose the nearest useful node: food first when hungry, else wood, else stone.
        const needFood = hunger < 65;
        const wanted: Kind[] = needFood
          ? ["berry", "mushroom", "tree", "rock"]
          : wood < 8
            ? ["tree", "berry", "rock", "mushroom"]
            : ["rock", "tree", "berry", "mushroom"];
        let target: Node_ | null = null;
        for (const kind of wanted) {
          let best: Node_ | null = null;
          let bestD = Infinity;
          for (const n of nodes) {
            if (n.kind !== kind || n.amount <= 0) continue;
            const d = dist(px, py, n.x, n.y);
            if (d < bestD) { bestD = d; best = n; }
          }
          if (best) { target = best; break; }
        }
        if (target) {
          if (dist(px, py, target.x, target.y) <= 0) {
            const y = KIND_YIELD[target.kind];
            if (y.item === "wood") wood += y.n;
            else if (y.item === "stone") stone += y.n;
            else food += y.n;
            target.amount -= 1;
            gathered++;
            action = `gather-${target.kind}`;
            if (target.amount <= 0) log(t, `A ${target.kind} node is picked clean.`);
          } else {
            if (px !== target.x) px += Math.sign(target.x - px);
            else if (py !== target.y) py += Math.sign(target.y - py);
            action = `move-to-${target.kind}`;
          }
        }
      }
    }

    // Shelter softens wolf bites already handled above; starvation and
    // wolf damage are the only ways health falls in this simulation.
    if (hp <= 0) {
      hp = 0;
      outcome = hunger <= 0 ? "died-starving" : "died-to-wolves";
      log(t, hunger <= 0 ? "You starve in the dark. The ember goes out." : "The wolves bring you down. The ember goes out.");
      ticks.push({
        t, day, phase, x: px, y: py, hp: Math.round(hp * 100) / 100,
        hunger: Math.round(hunger * 100) / 100, wood, stone, food,
        shelter, campfire, wolves: wolves.length, action: "died",
      });
      endTick = t + 1;
      break;
    }

    ticks.push({
      t, day, phase, x: px, y: py, hp: Math.round(hp * 100) / 100,
      hunger: Math.round(hunger * 100) / 100, wood, stone, food,
      shelter, campfire, wolves: wolves.length, action,
    });
  }

  if (outcome === "survived") {
    log(TOTAL_TICKS - 1, `Dawn breaks after night ${TOTAL_DAYS}: three days survived, shelter standing, fire still warm. You lived.`);
  }
  return {
    ticks,
    events,
    outcome,
    daysSurvived: outcome === "survived" ? TOTAL_DAYS : Math.floor(endTick / TICKS_PER_DAY) + 1,
  };
}

function main(): void {
  const result = simulate();
  const last = result.ticks[result.ticks.length - 1];
  const summary = {
    game: "Emberfall Survival",
    seed: SEED,
    world: `${WORLD_W}x${WORLD_H}`,
    ticks: result.ticks.length,
    days: TOTAL_DAYS,
    outcome: result.outcome,
    daysSurvived: result.daysSurvived,
    finalHp: last.hp,
    finalHunger: last.hunger,
    finalInventory: { wood: last.wood, stone: last.stone, food: last.food },
    shelter: last.shelter,
    campfire: last.campfire,
  };
  const doc = {
    game: "Emberfall Survival",
    seed: SEED,
    world: { width: WORLD_W, height: WORLD_H, ticksPerDay: TICKS_PER_DAY, days: TOTAL_DAYS },
    rules: [
      "Day/night cycle: 150 day ticks, 90 night ticks per day.",
      "Hunger drains every tick; eating food restores 28 hunger.",
      "Gather wood, stone and food from nodes; 8 wood builds a shelter, 4 wood + 2 stone builds a campfire.",
      "Wolves spawn at dusk and chase the player; fighting them costs health, a shelter makes each hit stronger.",
      "Cold nights without a campfire drain health; hunger at zero drains health.",
      "Survive all 3 days to win; health at zero is death.",
    ],
    summary,
    events: result.events,
    ticks: result.ticks,
  };
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || join(process.cwd(), "output");
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, "action-log.json");
  writeFileSync(outPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
  console.log(`Emberfall Survival — seed ${SEED}`);
  console.log(`Outcome: ${summary.outcome} after ${summary.daysSurvived} day(s), ${summary.ticks} ticks`);
  console.log(`Final HP ${summary.finalHp}, hunger ${summary.finalHunger}, wood ${summary.finalInventory.wood}, stone ${summary.finalInventory.stone}, food ${summary.finalInventory.food}`);
  console.log(`Shelter ${summary.shelter}, campfire ${summary.campfire}`);
  console.log(`Action log: ${outPath}`);
}

main();
