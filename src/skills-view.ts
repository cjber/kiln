import { join } from "node:path";
import { type Color, type Frame, inset, type Key, paint, split, text, truncate } from "tui";
import {
  createSkill,
  importSkill,
  type LinkState,
  listSkills,
  repairSkill,
  type SkillScope,
  type SkillStore,
  shareSkill,
  skillStore,
  unshareSkill,
} from "./skills";
import { color, padToWidth, typed, untilde } from "./tui";

type Props = {
  project: string;
  onBack: () => void;
  edit: (path: string) => Promise<void>;
  redraw?: () => void;
  loadSkills?: (store: SkillStore) => ReturnType<typeof listSkills>;
};

const colours: Record<LinkState, Color> = { shared: color.green, missing: color.purple, conflict: color.yellow };

export function createSkillsView({ project, onBack, edit, loadSkills = listSkills, redraw = () => {} }: Props) {
  let scope: SkillScope = "user";
  let selected = 0;
  let input = "";
  let mode: "list" | "new" | "import" | "unlink" | "repair" = "list";
  let notice = "";
  let busy = false;
  let store = skillStore(scope, project);
  let problem = "";
  let skills: ReturnType<typeof listSkills> = [];

  function refresh() {
    try {
      skills = loadSkills(store);
      problem = "";
    } catch (error) {
      skills = [];
      problem = error instanceof Error ? error.message : String(error);
    }
    selected = Math.max(0, Math.min(selected, skills.length - 1));
  }

  async function action(run: () => void | Promise<void>) {
    busy = true;
    try {
      await run();
    } catch (error) {
      notice = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      redraw();
    }
  }

  function keys(key: Key): boolean {
    if (busy) return true;
    const name = key.base;
    const current = skills[selected];
    if (key.ctrl && name === "c") {
      onBack();
      return true;
    }
    const cleared = notice !== "";
    notice = "";
    if (mode === "repair") {
      mode = "list";
      if (name === "y" && current)
        void action(() => {
          const backups = repairSkill(store, current.name);
          notice = backups.length
            ? `shared; conflicts backed up under ${store.directory}/.kiln-backups`
            : "shared with Claude, Codex, OpenCode, Pi and Muse";
        });
      return true;
    }
    if (mode === "unlink") {
      mode = "list";
      if (name === "y" && current)
        void action(() => {
          unshareSkill(store, current.name);
          notice = "Claude and Pi links removed; the shared files and Codex and OpenCode access remain";
        });
      return true;
    }
    if (mode !== "list") {
      if (name === "escape") mode = "list";
      else if (name === "backspace") input = input.slice(0, -1);
      else if (name === "enter") {
        const create = mode === "new";
        mode = "list";
        void action(async () => {
          const path = create ? createSkill(store, input) : importSkill(store, untilde(input));
          notice = `saved ${path}; press l to share with Claude and Pi`;
          if (create) await edit(join(path, "SKILL.md"));
        });
      } else {
        const value = typed(key);
        if (value) input += value;
      }
      return true;
    }
    if (name === "escape" || name === "q") onBack();
    else if (name === "u" || name === "p") {
      scope = name === "u" ? "user" : "project";
      store = skillStore(scope, project);
      selected = 0;
      refresh();
    } else if (name === "j" || name === "down") selected = Math.max(0, Math.min(selected + 1, skills.length - 1));
    else if (name === "k" || name === "up") selected = Math.max(selected - 1, 0);
    else if (name === "r") refresh();
    else if (name === "n" || name === "i") {
      input = "";
      mode = name === "n" ? "new" : "import";
    } else if (name === "enter" && current) void action(() => edit(join(current.directory, "SKILL.md")));
    else if (name === "l" && current)
      void action(() => {
        shareSkill(store, current.name);
        notice = "shared with Claude, Codex, OpenCode, Pi and Muse; reload skills in existing sessions";
      });
    else if (name === "f" && current) mode = "repair";
    else if (name === "x" && current) mode = "unlink";
    else return cleared;
    return true;
  }

  function view(frame: Frame) {
    refresh();
    paint(frame, frame.rect, { bg: color.bg });
    const area = inset(frame.rect, [0, 1]);
    const [header, path, , table, body, legend, count, status, commands, navigation] = split(
      area,
      "rows",
      [1, 1, 1, 1, -1, 1, 1, 1, 1, 1],
    );
    const pageSize = Math.max(1, body.rows);
    const start = Math.floor(selected / pageSize) * pageSize;
    const nameWidth = Math.max(12, Math.min(40, frame.rect.columns - 38));
    const current = skills[selected];
    text(
      frame,
      header.x,
      header.y,
      `kiln skills · ${scope === "user" ? "user / this machine" : "project"}`,
      { fg: color.fgBright, bold: true },
      header,
    );
    text(frame, path.x, path.y, truncate(store.directory, path.columns), { fg: color.fgDim }, path);
    text(
      frame,
      table.x,
      table.y,
      `  ${"skill".padEnd(nameWidth)} Claude    Pi        source`,
      { fg: color.comment },
      table,
    );
    skills.slice(start, start + pageSize).forEach((skill, offset) => {
      const active = start + offset === selected;
      const bg = active ? color.bg2 : color.bg;
      const y = body.y + offset;
      const name = padToWidth(truncate(skill.name, nameWidth), nameWidth);
      let x = text(
        frame,
        body.x,
        y,
        `${active ? "› " : "  "}${name} `,
        { fg: active ? color.peach : color.fg, bg },
        body,
      );
      x = text(frame, x, y, skill.claude.padEnd(10), { fg: colours[skill.claude], bg }, body);
      x = text(frame, x, y, skill.pi.padEnd(10), { fg: colours[skill.pi], bg }, body);
      text(frame, x, y, skill.external ? "link" : "shared dir", { fg: color.fgDim, bg }, body);
    });
    if (!skills.length)
      text(
        frame,
        body.x,
        body.y,
        "no shared skills · n to create one · i to copy an existing skill",
        { fg: color.fgDim },
        body,
      );

    let x = text(frame, legend.x, legend.y, "shared ready", { fg: colours.shared }, legend);
    x = text(frame, x, legend.y, " · ", { fg: color.fgBright }, legend);
    x = text(frame, x, legend.y, "missing link", { fg: colours.missing }, legend);
    x = text(frame, x, legend.y, " · ", { fg: color.fgBright }, legend);
    text(frame, x, legend.y, "conflict needs repair", { fg: colours.conflict }, legend);
    text(
      frame,
      count.x,
      count.y,
      truncate(`Codex reads shared files · ${skills.length ? selected + 1 : 0}/${skills.length}`, count.columns),
      { fg: color.fgDim },
      count,
    );
    const guidance =
      problem ||
      notice ||
      (busy
        ? "editor open"
        : mode === "new"
          ? `new skill name: ${input}`
          : mode === "import"
            ? `copy skill directory: ${input}`
            : mode === "unlink"
              ? `remove Claude and Pi links for ${current?.name}? y confirms`
              : mode === "repair"
                ? `use shared ${current?.name}; back up adapter conflicts? y confirms`
                : "l shares missing links; f backs up conflicts and shares");
    text(frame, status.x, status.y, truncate(guidance, status.columns), { fg: color.peach }, status);
    text(frame, commands.x, commands.y, "j/k move · l share · f repair · enter edit", { fg: color.fgDim }, commands);
    text(
      frame,
      navigation.x,
      navigation.y,
      "u user · p project · n new · i import · x unlink · q back",
      { fg: color.fgDim },
      navigation,
    );
  }
  return { view, keys };
}
