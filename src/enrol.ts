import { HTMLElement, parse } from "node-html-parser";
import { Moodle } from "./moodle";
import type { Tool, ToolContent } from "./tools";

const TOKEN_TTL_SECONDS = 15 * 60;
const SELF_FORM = /_enrol_self_enrol_form$/;

const clean = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const text = (t: string): ToolContent[] => [{ type: "text", text: t }];

interface PendingEnrolment {
  courseId: number;
  courseName: string;
  instanceId: string;
  method: string;
  needsKey: boolean;
  /** Set when the course uses the modal dynamic form instead of a static form. */
  formClass?: string;
}

interface SelfEnrolForm {
  instanceId: string;
  method: string;
  needsKey: boolean;
  action: string;
  fields: [string, string][];
}

async function enrolledCourseIds(m: Moodle): Promise<Set<number>> {
  return new Set((await enrolledCourses(m)).keys());
}

/** Course id → full name for every course the user is enrolled in. */
async function enrolledCourses(m: Moodle): Promise<Map<number, string>> {
  const data = await m.ajax<{ courses: { id: number; fullname: string }[] }>("core_course_get_enrolled_courses_by_timeline_classification", {
    offset: 0,
    limit: 0,
    classification: "all",
    sort: "fullname",
  });
  return new Map(data.courses.map((c) => [c.id, clean(c.fullname)]));
}

interface PendingUnenrolment {
  courseId: number;
  courseName: string;
  /** Path of the plugin's unenrolself.php including enrolid, e.g. /enrol/self/unenrolself.php?enrolid=36633 */
  path: string;
}

/**
 * Finds the "Mich aus dem Kurs abmelden" link on the course page. Moodle only shows it when the
 * enrolment method allows self-unenrolment (normally only self-enrolment).
 */
async function findUnenrolPath(m: Moodle, courseId: number): Promise<string | null> {
  const { res } = await m.fetch(`/course/view.php?id=${courseId}`);
  const html = (await res.text()).replace(/&amp;/g, "&");
  const match = html.match(/\/enrol\/([a-z0-9_]+)\/unenrolself\.php\?enrolid=(\d+)/);
  return match ? `/enrol/${match[1]}/unenrolself.php?enrolid=${match[2]}` : null;
}

/** Finds the self-enrolment forms on enrol/index.php, with all fields needed to submit them. */
export function selfEnrolForms(root: HTMLElement, pageUrl: string): SelfEnrolForm[] {
  const forms: SelfEnrolForm[] = [];
  for (const form of root.querySelectorAll("form")) {
    const inputs = form.querySelectorAll("input");
    const marker = inputs.find((i) => SELF_FORM.test(i.getAttribute("name") ?? ""));
    if (!marker) continue;
    const instanceId =
      inputs.find((i) => i.getAttribute("name") === "instance")?.getAttribute("value") ??
      (marker.getAttribute("name") ?? "").match(/^_qf__(\d+)_/)?.[1] ??
      "";
    // The method's heading ("Selbsteinschreibung (Teilnehmer/in)") sits in the form's legend or just before it.
    const legend = clean(form.querySelector("legend")?.text) || clean(form.querySelector("h3, h4")?.text);
    const fields: [string, string][] = [];
    for (const i of inputs) {
      const name = i.getAttribute("name");
      const type = (i.getAttribute("type") ?? "text").toLowerCase();
      if (!name || type === "password" || type === "checkbox" || type === "radio") continue;
      fields.push([name, i.getAttribute("value") ?? ""]);
    }
    forms.push({
      instanceId,
      method: legend || "Selbsteinschreibung",
      needsKey: inputs.some((i) => (i.getAttribute("type") ?? "").toLowerCase() === "password"),
      action: new URL(form.getAttribute("action") || pageUrl, pageUrl).toString(),
      fields,
    });
  }
  return forms;
}

async function loadEnrolPage(m: Moodle, courseId: number) {
  const { res, finalUrl } = await m.fetch(`/enrol/index.php?id=${courseId}`);
  const html = await res.text();
  const root = parse(html);
  const courseName =
    clean(root.querySelector(".coursebox .coursename")?.text) ||
    clean(root.querySelector("title")?.text.replace(/\|.*$/, "")) ||
    `Kurs ${courseId}`;
  return { root, finalUrl, courseName, alreadyEnrolled: finalUrl.includes("/course/view.php") };
}

interface DynamicSelfEnrol {
  instanceId: string;
  method: string;
  formClass: string;
}

/** Newer Moodle (and HM) shows self-enrolment as a button that opens a modal "dynamic form" loaded via AJAX. */
export function dynamicSelfEnrols(root: HTMLElement, courseId: number): DynamicSelfEnrol[] {
  const out: DynamicSelfEnrol[] = [];
  for (const box of root.querySelectorAll('.enrol-instance[data-enrol="self"]')) {
    const button = box.querySelector("[data-form]");
    const instanceId = box.getAttribute("data-instanceid") ?? button?.getAttribute("data-instance") ?? "";
    if (!button || !instanceId) continue;
    if (button.getAttribute("data-id") && button.getAttribute("data-id") !== String(courseId)) continue;
    out.push({
      instanceId,
      method: clean(box.querySelector("h3, h4")?.text) || clean(button.getAttribute("data-title")) || "Selbsteinschreibung",
      formClass: button.getAttribute("data-form") ?? "enrol_self\\form\\enrol_form",
    });
  }
  return out;
}

interface DynamicFormResult {
  submitted: boolean;
  html: string;
}

async function dynamicForm(m: Moodle, formClass: string, formdata: URLSearchParams): Promise<DynamicFormResult> {
  const r = await m.ajax<{ submitted: boolean; html?: string }>("core_form_dynamic_form", {
    form: formClass,
    formdata: formdata.toString(),
  });
  return { submitted: !!r.submitted, html: r.html ?? "" };
}

/** Hidden/text fields of a rendered form (without password, checkbox, radio and buttons). */
function formFields(root: HTMLElement): [string, string][] {
  const fields: [string, string][] = [];
  for (const i of root.querySelectorAll("input")) {
    const name = i.getAttribute("name");
    const type = (i.getAttribute("type") ?? "text").toLowerCase();
    if (!name || ["password", "checkbox", "radio", "submit", "button"].includes(type)) continue;
    fields.push([name, i.getAttribute("value") ?? ""]);
  }
  return fields;
}

/** Loads the empty modal form (no _qf__ marker, so Moodle does not process anything). */
async function loadDynamicForm(m: Moodle, d: DynamicSelfEnrol, courseId: number) {
  const r = await dynamicForm(m, d.formClass, new URLSearchParams({ id: String(courseId), instance: d.instanceId }));
  const root = parse(r.html);
  return {
    root,
    fields: formFields(root),
    needsKey: root.querySelectorAll("input").some((i) => (i.getAttribute("type") ?? "").toLowerCase() === "password"),
  };
}

/** Moodle shows form errors next to the field or in a notification box. */
export function errorMessage(root: HTMLElement): string {
  const candidates = [
    ...root.querySelectorAll(".invalid-feedback, .form-control-feedback, .error"),
    ...root.querySelectorAll(".alert-danger, .alert-warning, .alert-error"),
  ];
  return candidates.map((e) => clean(e.text)).find(Boolean) ?? "";
}

function randomToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}


const UNENROL_TOOLS: Tool[] = [
  {
    name: "prepare_unenrolment",
    title: "Ausschreibung vorbereiten",
    description:
      "Prüft, ob sich der Nutzer selbst aus einem Kurs ausschreiben kann, schreibt aber noch NICHT aus. Liefert einen Bestätigungscode, der 15 Minuten gilt. " +
      "Danach dem Nutzer den genauen Kursnamen nennen und seine ausdrückliche Freigabe für genau diesen Kurs einholen; erst dann unenrol_from_course aufrufen. " +
      "Nie auf eigene Initiative verwenden.",
    inputSchema: {
      type: "object",
      properties: { course_id: { type: "integer", description: "Kurs-ID, z. B. aus list_courses" } },
      required: ["course_id"],
    },
    async run(m, args, ctx) {
      const courseId = Number(args.course_id);
      const courses = await enrolledCourses(m);
      const courseName = courses.get(courseId);
      if (!courseName) return text(`Du bist in Kurs ${courseId} nicht eingeschrieben, es gibt also nichts auszuschreiben.`);
      const path = await findUnenrolPath(m, courseId);
      if (!path) {
        return text(
          `Aus „${courseName}“ (Kurs-ID ${courseId}) kannst du dich nicht selbst ausschreiben. ` +
            "Das geht nur bei Selbsteinschreibung; bei manueller Einschreibung oder Einschreibung über das Studiensystem muss das die Lehrperson machen.",
        );
      }
      const token = randomToken();
      const pending: PendingUnenrolment = { courseId, courseName, path };
      await ctx.env.MOODLE_KV.put(`unenrol:${token}`, JSON.stringify(pending), { expirationTtl: TOKEN_TTL_SECONDS });
      return text(
        [
          `Kurs: ${courseName} (Kurs-ID ${courseId})`,
          `Bestätigungscode: ${token} (15 Minuten gültig)`,
          "",
          "Noch NICHT ausgeschrieben. Achtung: Beim Ausschreiben können Abgaben, Bewertungen und Forenbeiträge in diesem Kurs für den Nutzer unsichtbar werden " +
            "oder verloren gehen, und für die erneute Einschreibung braucht er eventuell wieder ein Kennwort.",
          "Den Nutzer jetzt ausdrücklich fragen, ob er sich aus genau diesem Kurs ausschreiben will. Nur nach seinem klaren Ja unenrol_from_course mit diesem Code aufrufen.",
        ].join("\n"),
      );
    },
  },
  {
    name: "unenrol_from_course",
    title: "Aus Kurs ausschreiben",
    description:
      "Schreibt den Nutzer aus einem Kurs aus. NUR aufrufen, nachdem der Nutzer im Chat ausdrücklich zugestimmt hat, sich aus genau diesem Kurs auszuschreiben, " +
      "und nur mit dem Bestätigungscode aus prepare_unenrolment. Ein Code gilt für genau einen Kurs und kann nur einmal verwendet werden.",
    inputSchema: {
      type: "object",
      properties: { confirmation_token: { type: "string", description: "Bestätigungscode aus prepare_unenrolment" } },
      required: ["confirmation_token"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    async run(m, args, ctx) {
      const key = `unenrol:${String(args.confirmation_token ?? "").trim()}`;
      const pending = await ctx.env.MOODLE_KV.get<PendingUnenrolment>(key, "json");
      if (!pending) {
        return text("Der Bestätigungscode ist ungültig oder abgelaufen. Bitte zuerst prepare_unenrolment aufrufen und die Freigabe neu einholen.");
      }
      await ctx.env.MOODLE_KV.delete(key);

      if (!(await enrolledCourseIds(m)).has(pending.courseId)) {
        return text(`Du bist in „${pending.courseName}“ schon nicht mehr eingeschrieben.`);
      }
      // The confirmation page (without confirm=1) changes nothing; its "Weiter" button carries confirm=1 and the sesskey.
      const { res, finalUrl } = await m.fetch(pending.path);
      const root = parse(await res.text());
      const form = root
        .querySelectorAll("form")
        .find((f) => f.querySelectorAll("input").some((i) => i.getAttribute("name") === "confirm" && i.getAttribute("value") === "1"));
      if (!form) return text(`Die Ausschreibung aus „${pending.courseName}“ ist nicht möglich (keine Bestätigungsseite gefunden).`);
      const action = new URL(form.getAttribute("action") || finalUrl, finalUrl);
      if (!/\/enrol\/[a-z0-9_]+\/unenrolself\.php$/.test(action.pathname)) {
        return text(`Unerwartete Bestätigungsseite beim Ausschreiben aus „${pending.courseName}“, abgebrochen.`);
      }
      const body = new URLSearchParams(formFields(form));
      const method = (form.getAttribute("method") ?? "post").toLowerCase();
      if (method === "get") {
        for (const [k, v] of body) action.searchParams.set(k, v);
        await m.fetch(action.toString());
      } else {
        await m.fetch(action.toString(), {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        });
      }

      const still = await enrolledCourseIds(m).catch(() => null);
      if (still && !still.has(pending.courseId)) return text(`Aus „${pending.courseName}“ (Kurs-ID ${pending.courseId}) ausgeschrieben.`);
      if (!still) return text(`Ausschreibung aus „${pending.courseName}“ abgeschickt, konnte das Ergebnis aber nicht prüfen. Bitte in Moodle nachsehen.`);
      return text(`Die Ausschreibung aus „${pending.courseName}“ hat nicht geklappt, du bist weiterhin eingeschrieben.`);
    },
  },
];

export const ENROL_TOOLS: Tool[] = [
  {
    name: "search_courses",
    title: "Moodle-Kurse suchen",
    description:
      "Durchsucht alle Kurse im HM-Moodle (nicht nur die eigenen) nach Name, Kürzel, Dozent oder Beschreibung. Liefert Kurs-ID, Name, Dozenten, Kursbereich, Einschreibemethoden und ob der Nutzer schon eingeschrieben ist.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Suchbegriff, z. B. „Thermodynamik“ oder ein Dozentenname" },
        page: { type: "integer", minimum: 1, description: "Ergebnisseite, je 20 Kurse (Standard 1)" },
      },
      required: ["query"],
    },
    async run(m, args) {
      const query = String(args.query ?? "").trim();
      if (!query) return text("Bitte einen Suchbegriff angeben.");
      const page = Math.max(1, Number(args.page ?? 1));
      const { res, finalUrl } = await m.fetch(
        `/course/search.php?search=${encodeURIComponent(query)}&perpage=20&page=${page - 1}`,
      );
      const root = parse(await res.text());
      const boxes = root.querySelectorAll(".coursebox[data-courseid]");
      if (!boxes.length) return text(`Keine Kurse für „${query}“ gefunden.`);
      const enrolled = await enrolledCourseIds(m).catch(() => new Set<number>());
      const total = clean(root.querySelector("#region-main h2, #region-main h3")?.text).match(/(\d+)/)?.[1];

      const lines = boxes.map((box) => {
        const id = Number(box.getAttribute("data-courseid"));
        const link = box.querySelector(".coursename a");
        const name = clean(link?.text);
        const teachers = box.querySelectorAll(".teachers li").map((li) => clean(li.text).replace(/^[^:]+:\s*/, ""));
        const category = clean(box.querySelector(".coursecat a")?.text);
        const methods = [
          ...new Set(
            box
              .querySelectorAll(".enrolmenticons [title], .enrolmenticons img[alt]")
              .map((e) => clean(e.getAttribute("title") ?? e.getAttribute("alt")))
              .filter(Boolean),
          ),
        ];
        return [
          `- **${name}** (Kurs-ID ${id})${enrolled.has(id) ? " · bereits eingeschrieben" : ""}`,
          teachers.length ? `  Dozent: ${teachers.join(", ")}` : "",
          category ? `  Bereich: ${category}` : "",
          methods.length ? `  Einschreibung: ${methods.join(", ")}` : "",
          `  ${link?.getAttribute("href") ?? `${m.base}/course/view.php?id=${id}`}`,
        ]
          .filter(Boolean)
          .join("\n");
      });
      const head = `${total ? `${total} Kurse` : `${boxes.length} Kurse auf dieser Seite`} für „${query}“, Seite ${page}.`;
      return text(`${head}\nSuche im Browser: ${finalUrl}\n\n${lines.join("\n\n")}`);
    },
  },
  {
    name: "prepare_enrolment",
    title: "Einschreibung vorbereiten",
    description:
      "Prüft, ob und wie sich der Nutzer in einen Kurs selbst einschreiben kann (mit oder ohne Einschreibekennwort), schreibt aber noch NICHT ein. " +
      "Liefert einen Bestätigungscode, der 15 Minuten gilt. Danach dem Nutzer Kursname und Methode nennen und seine ausdrückliche Freigabe einholen; erst dann enrol_in_course aufrufen.",
    inputSchema: {
      type: "object",
      properties: { course_id: { type: "integer", description: "Kurs-ID, z. B. aus search_courses" } },
      required: ["course_id"],
    },
    async run(m, args, ctx) {
      const courseId = Number(args.course_id);
      const enrolled = await enrolledCourseIds(m).catch(() => new Set<number>());
      if (enrolled.has(courseId)) return text(`Du bist in Kurs ${courseId} bereits eingeschrieben.\n${m.base}/course/view.php?id=${courseId}`);
      const page = await loadEnrolPage(m, courseId);
      if (page.alreadyEnrolled) return text(`Du bist in „${page.courseName}“ (Kurs-ID ${courseId}) bereits eingeschrieben.`);
      let found: { instanceId: string; method: string; needsKey: boolean; formClass?: string } | undefined;
      const dyn = dynamicSelfEnrols(page.root, courseId)[0];
      if (dyn) {
        const form = await loadDynamicForm(m, dyn, courseId);
        found = { instanceId: dyn.instanceId, method: dyn.method, needsKey: form.needsKey, formClass: dyn.formClass };
      } else {
        const f = selfEnrolForms(page.root, page.finalUrl)[0];
        if (f) found = { instanceId: f.instanceId, method: f.method, needsKey: f.needsKey };
      }
      if (!found) {
        const methods = page.root.querySelectorAll("#region-main h3, #region-main h4, #region-main legend").map((h) => clean(h.text));
        return text(
          `In „${page.courseName}“ (Kurs-ID ${courseId}) ist keine Selbsteinschreibung möglich.` +
            (methods.length ? `\nAngezeigte Optionen: ${methods.join(", ")}` : "") +
            "\nEinschreiben kann dich dann nur die Lehrperson.",
        );
      }
      const form = found;
      const token = randomToken();
      const pending: PendingEnrolment = {
        courseId,
        courseName: page.courseName,
        instanceId: form.instanceId,
        method: form.method,
        needsKey: form.needsKey,
        formClass: form.formClass,
      };
      await ctx.env.MOODLE_KV.put(`enrol:${token}`, JSON.stringify(pending), { expirationTtl: TOKEN_TTL_SECONDS });
      return text(
        [
          `Kurs: ${page.courseName} (Kurs-ID ${courseId})`,
          `Methode: ${form.method}`,
          form.needsKey
            ? "Ein Einschreibekennwort wird benötigt. Der Nutzer muss es nennen (kommt meist von der Lehrperson, z. B. in der ersten Vorlesung)."
            : "Kein Einschreibekennwort nötig.",
          `Bestätigungscode: ${token} (15 Minuten gültig)`,
          "",
          "Noch NICHT eingeschrieben. Den Nutzer jetzt ausdrücklich fragen, ob er sich in diesen Kurs einschreiben will" +
            (form.needsKey ? ", und nach dem Kennwort fragen" : "") +
            ". Nur nach seiner Zustimmung enrol_in_course mit diesem Code aufrufen.",
        ].join("\n"),
      );
    },
  },
  {
    name: "enrol_in_course",
    title: "In Kurs einschreiben",
    description:
      "Schreibt den Nutzer per Selbsteinschreibung in einen Kurs ein. NUR aufrufen, nachdem der Nutzer im Chat ausdrücklich zugestimmt hat, " +
      "und nur mit dem Bestätigungscode aus prepare_enrolment. Ein Code gilt für genau einen Kurs und kann nur einmal verwendet werden.",
    inputSchema: {
      type: "object",
      properties: {
        confirmation_token: { type: "string", description: "Bestätigungscode aus prepare_enrolment" },
        enrolment_key: { type: "string", description: "Einschreibekennwort, falls der Kurs eines verlangt" },
      },
      required: ["confirmation_token"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    async run(m, args, ctx) {
      const key = `enrol:${String(args.confirmation_token ?? "").trim()}`;
      const pending = await ctx.env.MOODLE_KV.get<PendingEnrolment>(key, "json");
      if (!pending) {
        return text("Der Bestätigungscode ist ungültig oder abgelaufen. Bitte zuerst prepare_enrolment aufrufen und die Freigabe neu einholen.");
      }
      await ctx.env.MOODLE_KV.delete(key);
      const enrolmentKey = args.enrolment_key ? String(args.enrolment_key) : "";
      if (pending.needsKey && !enrolmentKey) {
        return text(`„${pending.courseName}“ verlangt ein Einschreibekennwort. Bitte den Nutzer danach fragen und die Einschreibung neu vorbereiten.`);
      }

      // Load the page again for a fresh sesskey and form fields.
      const page = await loadEnrolPage(m, pending.courseId);
      if (page.alreadyEnrolled) return text(`Du bist in „${pending.courseName}“ bereits eingeschrieben.`);
      let html = "";
      let finalUrl = "";
      let submitted = false;
      if (pending.formClass) {
        const dyn = dynamicSelfEnrols(page.root, pending.courseId).find((d) => d.instanceId === pending.instanceId);
        if (!dyn) return text(`Die Selbsteinschreibung für „${pending.courseName}“ ist nicht mehr verfügbar.`);
        const form = await loadDynamicForm(m, dyn, pending.courseId);
        const body = new URLSearchParams(form.fields);
        if (form.needsKey) body.set("enrolpassword", enrolmentKey);
        const r = await dynamicForm(m, dyn.formClass, body);
        submitted = r.submitted;
        html = r.html;
      } else {
        const form = selfEnrolForms(page.root, page.finalUrl).find((f) => f.instanceId === pending.instanceId);
        if (!form) return text(`Die Selbsteinschreibung für „${pending.courseName}“ ist nicht mehr verfügbar.`);
        const body = new URLSearchParams(form.fields);
        if (form.needsKey) body.set("enrolpassword", enrolmentKey);
        const r = await m.fetch(form.action, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        });
        html = await r.res.text();
        finalUrl = r.finalUrl;
      }

      const enrolled = await enrolledCourseIds(m).catch(() => null);
      if (submitted || enrolled?.has(pending.courseId) || finalUrl.includes("/course/view.php")) {
        return text(`Eingeschrieben in „${pending.courseName}“ (Kurs-ID ${pending.courseId}).\n${m.base}/course/view.php?id=${pending.courseId}`);
      }
      const error = errorMessage(parse(html));
      return text(
        `Die Einschreibung in „${pending.courseName}“ hat nicht geklappt${error ? `: ${error}` : "."}` +
          (pending.needsKey ? "\nVermutlich ist das Einschreibekennwort falsch." : ""),
      );
    },
  },
  ...UNENROL_TOOLS,
];
