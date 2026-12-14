// ============================================================================
// CAPA AUTÓNOMA — «Mi Gestión Escolar» (SOLO vive en la copia desplegable)
// ----------------------------------------------------------------------------
// Este archivo es el «servidor» de la copia publicada: intercepta las
// llamadas de datos de la app (POST ./actions) y las responde en el propio
// equipo, sin depender del servidor de Muse.
//
//   · MODO LOCAL (sin credenciales de Firebase en firebase-config.js):
//     todo vive en este equipo (IndexedDB), primero local siempre, con la
//     MISMA lógica de cuentas, roles, aprobaciones, topes y permisos de la
//     versión de Muse. Las contraseñas se guardan SOLO como huella
//     irreversible (SHA-256 con sal), igual que en el servidor.
//
//   · MODO NUBE (con credenciales pegadas): las cuentas viven en Firebase
//     Authentication (las contraseñas SOLO las guarda Firebase) y los datos
//     se sincronizan con Firestore (plan Spark) aplicando la regla de la
//     dueña: gana el cambio MÁS RECIENTE (updatedAt en milisegundos,
//     Last-Write-Wins), con las reglas de deploy/firestore.rules.
//
//   · UNIFICACIÓN DE CUENTAS (2026-11-29): con nube configurada, la nube es
//     la fuente oficial de cuentas. Una cuenta que SOLO existe en este
//     equipo se ofrece migrar al entrar: la contraseña se valida contra su
//     huella local (SHA-256 con sal) y recién entonces se crea su cuenta de
//     Firebase Auth con la contraseña escrita en ese momento (nunca se
//     guarda ni se envía en texto plano desde el almacenamiento),
//     conservando usuario, roles y estado (activa queda activa; pendiente
//     queda pendiente y lo dice con claridad). Tras cada ingreso en la nube
//     queda en el equipo la huella de la contraseña, para seguir entrando
//     AQUÍ sin conexión; al volver la conexión se resincroniza todo.
//
//   · P21 (2026-11-29): «sistema vacío» lo decide la NUBE, nunca el
//     equipo — en un equipo nuevo con internet, si la nube ya tiene su
//     Administradora fundadora (marca ajustes/fundacion), «Crear cuenta»
//     jamás muestra el texto ni el camino de fundadora: el registro nace
//     «pendiente de aprobación». Solo una nube vacía CONFIRMADA (leída y
//     sin marca) abre ese camino; sin internet y con nube configurada no
//     se ofrece fundadora a ciegas (la cuenta nace pendiente en local).
//
//   · REGENERADO con la pasada de eficiencia A1–C2 (2026-11-29): espejo
//     fiel del servidor nuevo — Calificaciones (B3, colección
//     «calificaciones»), freno de intentos B4 (5 fallos → 15 minutos, con
//     desbloqueo de la administradora), año escolar configurable B6 (la
//     configuración viaja en su propio documento «ajustes/anoEscolar»,
//     el único que Directora y Coordinadora también escriben), teléfono
//     del tutor C2, bloques «Hora Libre / No disponible» y semilla de
//     horarios SIN conflictos falsos de A10 (titular única por grado en
//     los bloques + reparación única schedule_conflicts_repair_v1).
//
// La app de Muse NO usa este archivo: su funcionamiento queda intacto.
// ============================================================================
(function () {
  "use strict";
  if (window.__MGE_STANDALONE__) return;
  window.__MGE_STANDALONE__ = true;

  // ------------------------------------------------------------------ utilidades
  // mge-v37 (sobre v36/P7): versión de la app, visible en Diagnóstico y en la
  // pantalla de acceso/recuperación. El procedimiento de recuperación
  // se bloquea si la nube exige una versión mínima mayor (ver
  // assertAppVersionForRecovery): ejecutar el rescate con una
  // versión vieja en caché quemaba códigos y contaminaba el estado.
  const APP_VERSION = "mge-v37";
  const appVersionNum = (v) => {
    const m = /v(\d+)/.exec(String(v ?? ""));
    return m ? Number(m[1]) : 0;
  };
  const ROLES = ["Administradora", "Directora", "Coordinadora", "Maestra"];
  const ROLE_LIMITS = { Administradora: 1, Directora: 1, Coordinadora: 3, Maestra: null };
  const BASE_CATS = ["Exámenes", "Vacaciones/Feriado", "Evento", "Trimestre", "Sin docencia"];
  const JORNADA_START = 465, JORNADA_END = 1050;
  const nowMs = () => Date.now();
  const todayISO = () => new Date().toISOString().slice(0, 10);
  const isoFromTs = (ts) => new Date(ts).toISOString().slice(0, 10);
  function parseArr(s) {
    if (Array.isArray(s)) return s.filter((x) => typeof x === "string");
    try { const v = JSON.parse(s ?? "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; }
    catch { return []; }
  }
  // Conceptos extra de Cobros con monto propio (mge-v37): espejo exacto
  // de lib.ts y del servidor. Todo concepto que no sea Mensualidad ni
  // Mora (Cafetería, Uniformes, Evaluación, Fiesta y futuros de la lista
  // editable) se cobra con SU monto; el pago guarda el desglose
  // extraAmounts (JSON, como concepts) y amountExtra sigue siendo la
  // suma, así los totales y un equipo con la versión anterior leen lo
  // mismo. Con desglose enviado, un concepto marcado sin monto no se
  // guarda (nada de RD$0 fantasma); sin desglose (cliente viejo o pago
  // viejo combinado), amountExtra se respeta y el desglose solo se
  // deriva si hay UN concepto extra.
  function isExtraConcept(concept) {
    return concept !== "Mensualidad" && concept !== "Mora";
  }
  function parseExtraAmounts(s) {
    try {
      const v = Array.isArray(s) ? s : JSON.parse(s ?? "[]");
      if (!Array.isArray(v)) return [];
      return v.flatMap((e) => {
        if (!e || typeof e !== "object") return [];
        const amount = Math.trunc(Number(e.amount) || 0);
        return typeof e.concept === "string" && amount > 0 ? [{ concept: e.concept, amount }] : [];
      });
    } catch { return []; }
  }
  function normalizeExtraAmounts(concepts, extraAmounts, amountExtra) {
    if (extraAmounts == null) {
      const extras = concepts.filter(isExtraConcept);
      const total = Math.max(0, Math.trunc(Number(amountExtra) || 0));
      return {
        concepts: [...concepts],
        extraAmounts: extras.length === 1 && total > 0 ? [{ concept: extras[0], amount: total }] : [],
        amountExtra: total,
      };
    }
    const byConcept = new Map();
    for (const e of extraAmounts) {
      if (!e || !isExtraConcept(e.concept) || !concepts.includes(e.concept)) continue;
      const amount = Math.trunc(Number(e.amount) || 0);
      if (amount <= 0) continue;
      byConcept.set(e.concept, (byConcept.get(e.concept) ?? 0) + amount);
    }
    const clean = concepts
      .filter((c) => byConcept.has(c))
      .map((c) => ({ concept: c, amount: byConcept.get(c) }));
    return {
      concepts: concepts.filter((c) => !isExtraConcept(c) || byConcept.has(c)),
      extraAmounts: clean,
      amountExtra: clean.reduce((a, e) => a + e.amount, 0),
    };
  }
  const normPersonName = (s) => String(s ?? "").toLowerCase().replace(/^profe\s+/i, "").trim();
  // ── IDENTIDAD POR CONTENIDO (auditoría 2026-11-30, S-1) ──────────────
  // Un mismo estudiante (y una misma maestra) no puede existir dos veces:
  // además del uid, cada registro tiene una CLAVE NATURAL estable que se
  // calcula SOLO de su contenido — nombre normalizado (sin acentos, sin
  // «Profe», espacios colapsados) + grado + sección + tanda + fecha de
  // ingreso en estudiantes; nombre normalizado en maestras. La clave se
  // usa en TODAS las puertas: fusión al bajar/subir, migración C-2,
  // restauración de respaldos, importación y restablecimiento.
  const stripAccents = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const normKeyText = (s) => stripAccents(String(s ?? "").toLowerCase()).replace(/\s+/g, " ").trim();
  function studentNaturalKey(r) {
    return [
      normKeyText(`${r?.firstNames ?? ""} ${r?.lastNames ?? ""}`),
      normKeyText(r?.grade ?? ""), normKeyText(r?.section ?? "A"), normKeyText(r?.tanda ?? ""),
      r?.entryDate ?? "",
    ].join("|");
  }
  // CLAVE DÉBIL del estudiante (mge-v23): el MISMO niño sin la fecha
  // de ingreso. La clave natural la incluye, así que una copia con la
  // fecha ya completada a mano y la fila de la lista oficial (fecha en
  // blanco) NUNCA comparten clave ni uid determinista: la
  // deduplicación por contenido no puede ver que son el mismo niño.
  // La carga inicial y la pasada correctiva emparejan por esta clave:
  // nombre + grado + sección + tanda identifican al niño; la fecha es
  // un DATO que se completa, no parte de quién es.
  function studentWeakKey(r) {
    return [
      normKeyText(`${r?.firstNames ?? ""} ${r?.lastNames ?? ""}`),
      normKeyText(r?.grade ?? ""), normKeyText(r?.section ?? "A"), normKeyText(r?.tanda ?? ""),
    ].join("|");
  }
  function teacherNaturalKey(r) {
    return normKeyText(String(r?.name ?? "").replace(/^profe\s+/i, ""));
  }
  // uid DETERMINISTA desde una semilla de contenido (cyrb53 doble): dos
  // equipos que restauran el MISMO respaldo sin uid acuñan LA MISMA
  // identidad para el mismo registro, así que al sincronizar convergen a
  // UN documento en vez de multiplicarse (la raíz de los 236).
  function stableUid(seed) {
    const h = (str, s) => {
      let h1 = 0xdeadbeef ^ s, h2 = 0x41c6ce57 ^ s;
      for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
      }
      h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
      h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
      return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
    };
    const raw = (h(seed, 11) + h(seed, 77) + h(seed, 131)).slice(0, 32);
    const variant = (8 + (parseInt(raw.slice(16, 17), 16) % 4)).toString(16);
    return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-4${raw.slice(13, 16)}-${variant}${raw.slice(17, 20)}-${raw.slice(20, 32)}`;
  }
  // mge-v31 (B): la identidad de una APLICACIÓN de pago (P17) se deriva
  // de (pago, mes): un pago aplica a cada mes UNA sola vez por
  // construcción del plan, así que (paymentId, año, mes) ES su clave
  // natural. Con uid determinista, cualquier re-creación de la misma
  // aplicación — el reintento tras un timeout de 25 s, la re-aplicación
  // de una edición — acuña EL MISMO uid y reemplaza EL MISMO documento
  // en la nube, en vez de parir un gemelo que duplica el abono (en
  // vivo, 2026-12-05: octubre quedó aplicado dos veces, RD$2,000
  // debiendo ser RD$1,000, porque la edición re-aplicó con uids al
  // azar y la tumba de la aplicación vieja no llegó).
  function applicationNaturalKey(r) {
    if (r?.paymentId == null || r?.year == null || r?.month == null) return null;
    return `app:${r.paymentId}:${r.year}:${r.month}`;
  }
  const naturalUidFor = (table, row) => table === "students"
    ? stableUid(`student:${studentNaturalKey(row)}`)
    : table === "teachers" ? stableUid(`teacher:${teacherNaturalKey(row)}`)
    : table === "paymentApplications" ? (applicationNaturalKey(row) ? stableUid(applicationNaturalKey(row)) : null) : null;
  function schoolYearForISO(iso) {
    const y = Number(String(iso).slice(0, 4)); const m = Number(String(iso).slice(5, 7));
    const start = m >= 9 ? y : y - 1;
    return `${start}-${start + 1}`;
  }
  // Configuración del año escolar (B6), guardada como JSON en settings
  // (`school_year_config`). Sin configuración registrada, todo sigue con
  // la regla de siempre y el cierre interno es el oficial de 4 periodos.
  // ── JORNADA ESCOLAR (mge-v20) ─────────────────────────────────────
  // Bloques fijos del día (acto, recreos, salidas): viven en settings
  // (clave «jornada», JSON) y viajan sincronizados como cualquier
  // ajuste. Estas puras espejan EXACTAMENTE las de lib.ts (mismos
  // nombres y firmas) para la batería de paridad entre motores.
  const DEFAULT_JORNADA = [ {id:"acto",tanda:"Matutina",level:"ambas",start:465,end:480,label:"Acto cívico y religioso"}, {id:"recreo-ini-m",tanda:"Matutina",level:"Inicial",start:570,end:600,label:"Recreo Inicial"}, {id:"recreo-pri-m",tanda:"Matutina",level:"Primaria",start:615,end:640,label:"Recreo Primaria"}, {id:"salida-m",tanda:"Matutina",level:"ambas",start:720,end:720,label:"Salida matutina"}, {id:"entrada-v",tanda:"Vespertina",level:"ambas",start:810,end:810,label:"Entrada vespertina"}, {id:"recreo-ini-v",tanda:"Vespertina",level:"Inicial",start:930,end:960,label:"Recreo Inicial"}, {id:"recreo-pri-v",tanda:"Vespertina",level:"Primaria",start:975,end:1000,label:"Recreo Primaria"}, {id:"acto-salida-v",tanda:"Vespertina",level:"ambas",start:1040,end:1050,label:"Acto de salida"}, {id:"fin-v",tanda:"Vespertina",level:"ambas",start:1050,end:1050,label:"Fin de jornada"} ];
  // Valida un arreglo de bloques y devuelve su copia normalizada, o
  // null si CUALQUIER bloque es inválido (la jornada es un todo).
  function validateJornadaBlocks(v) {
    if (!Array.isArray(v) || v.length === 0) return null;
    const out = [];
    for (const b of v) {
      if (!b || typeof b !== "object") return null;
      if (typeof b.id !== "string" || b.id.length === 0) return null;
      if (b.tanda !== "Matutina" && b.tanda !== "Vespertina") return null;
      if (b.level !== "Inicial" && b.level !== "Primaria" && b.level !== "ambas") return null;
      if (!Number.isFinite(b.start) || !Number.isFinite(b.end)) return null;
      if (!(b.start >= 0 && b.start <= b.end && b.end <= 1050)) return null;
      if (typeof b.label !== "string" || b.label.length < 1 || b.label.length > 60) return null;
      out.push({ id: b.id, tanda: b.tanda, level: b.level, start: b.start, end: b.end, label: b.label });
    }
    return out;
  }
  function parseJornada(raw) {
    let v = raw;
    if (typeof raw === "string") { try { v = JSON.parse(raw); } catch { v = null; } }
    const valid = validateJornadaBlocks(v);
    return valid ?? DEFAULT_JORNADA.map((b) => ({ ...b }));
  }
  function fixedBlocksFor(jornada, tanda, level) {
    return parseJornada(jornada)
      .filter((b) => b.tanda === tanda && (b.level === "ambas" || b.level === level))
      .sort((a, b) => (a.start - b.start) || (a.end - b.end))
      .map((b) => ({ start: b.start, end: b.end, label: b.label }));
  }
  // ---------- Salida del centro (mge-v26): UNA SOLA regla, compartida ----------
  // Espejo de client/src/lib.ts y del servidor: un estudiante cuyo
  // TIPO VIGENTE es Transferido, Abandonado o Egresado está FUERA del
  // centro a todos los efectos, derivado SIEMPRE de su tipo actual —
  // nunca del `status` guardado, que es solo su reflejo. Si tipo y
  // status se desincronizan (una edición vieja, una fusión entre
  // equipos), manda el TIPO.
  const OUT_OF_CENTER_TYPES = ["Transferido", "Abandonado", "Egresado"];
  function isOutOfCenterType(type) { return OUT_OF_CENTER_TYPES.includes(type); }
  // Estado EFECTIVO de un estudiante: el que deriva de su tipo vigente.
  function effectiveStudentStatus(s) { return isOutOfCenterType(s.type) ? "historial" : s.status; }
  // Estudiantes de una maestra (pura, espejo de lib.ts): la de aula,
  // los suyos por titularidad (teacherName derivado); la especial, el
  // cruce grados×tandas de su ficha (con sus secciones, si las tiene).
  function studentsOfTeacher(t, students) {
    if (!t || !Array.isArray(students)) return [];
    const grades = Array.isArray(t.grades) ? t.grades : [];
    const tandas = Array.isArray(t.tandas) ? t.tandas : [];
    const sections = Array.isArray(t.sections) ? t.sections : [];
    return students.filter((s) => {
      // mge-v26: cuenta solo quien está DENTRO del centro según su
      // tipo vigente (la regla única de salida), no el status guardado.
      if (!s || effectiveStudentStatus(s) !== "activo") return false;
      if (t.kind === "especial") {
        return grades.includes(s.grade) && tandas.includes(s.tanda)
          && (sections.length === 0 || sections.includes(s.section));
      }
      return s.teacherName === t.name;
    });
  }
  // ── ORGANIZACIÓN AUTOMÁTICA DEL HORARIO (mge-v21) ──────────────
  // Espejo EXACTO de las puras de lib.ts/servidor: los bloques de
  // clase se generan desde las asignaciones de Maestros (fuente
  // única A12) en los periodos libres de la jornada guardada, sin
  // choques y sin tocar lo ya colocado a mano.
  function scheduleDistribution(grade) {
    if (["Pre-Kínder", "Kínder", "Pre-Primero"].includes(grade)) {
      return [
        ["Lengua Española", 5], ["Matemática", 5], ["Ciencias Sociales", 3],
        ["Ciencias Naturales", 3], ["Educación Artística", 3],
        ["Educación Física", 3], ["Formación Humana", 2], ["Inglés", 1],
      ];
    }
    if (grade === "1.º" || grade === "2.º" || grade === "3.º") {
      return [
        ["Lengua Española", 6], ["Matemática", 6], ["Ciencias Sociales", 3],
        ["Ciencias Naturales", 3], ["Educación Artística", 2],
        ["Educación Física", 2], ["Formación Humana", 1], ["Inglés", 2],
      ];
    }
    return [
      ["Lengua Española", 5], ["Matemática", 5], ["Ciencias Sociales", 3],
      ["Ciencias Naturales", 3], ["Educación Artística", 2],
      ["Educación Física", 2], ["Formación Humana", 1], ["Inglés", 4],
    ];
  }
  function freeSlotsFor(jornada, tanda, level) {
    const winStart = tanda === "Vespertina" ? 840 : 465;
    const winEnd = tanda === "Matutina" ? 720 : 1050;
    const fixed = fixedBlocksFor(jornada, tanda, level).filter((b) => b.end > b.start);
    const intervals = [];
    let cur = winStart;
    for (const b of fixed) {
      const s = Math.max(b.start, winStart);
      const e = Math.min(b.end, winEnd);
      if (e <= winStart || s >= winEnd) continue;
      if (s > cur) intervals.push([cur, s]);
      cur = Math.max(cur, e);
    }
    if (cur < winEnd) intervals.push([cur, winEnd]);
    const slots = [];
    for (const [a, b] of intervals) {
      let s = a;
      while (b - s >= 45) { slots.push([s, s + 45]); s += 45; }
      const rem = b - s;
      if (rem >= 20) slots.push([s, b]);
      else if (rem > 0) {
        const last = slots[slots.length - 1];
        if (last && last[1] === s) last[1] = b;
        else slots.push([s, b]);
      }
    }
    return slots;
  }
  function planScheduleGeneration(input) {
    const teachers = input.teachers;
    // La jornada puede llegar cruda (settings sin parsear o null): se
    // normaliza con la misma regla de la app — sin nada válido, la de
    // siempre del colegio.
    const jornada = parseJornada(input.jornada);
    const levelOf = (grade) => (["Pre-Kínder", "Kínder", "Pre-Primero"].includes(grade) ? "Inicial" : "Primaria");
    const gradeRank = (grade) => {
      const order = ["Pre-Kínder", "Kínder", "Pre-Primero", "1.º", "2.º", "3.º", "4.º", "5.º"];
      const i = order.indexOf(grade);
      return i < 0 ? order.length : i;
    };
    const overlaps = (a, b) => a.startMin < b.endMin && b.startMin < a.endMin;
    const groupsOf = (t) => {
      if (t.groups.length > 0) return new Set(t.groups);
      const set = new Set();
      for (const g of t.grades) for (const td of t.tandas) set.add(`${g}|${td}`);
      return set;
    };
    const covers = (t, g) => {
      if (!(t.sections.length === 0 || t.sections.includes(g.section))) return false;
      return groupsOf(t).has(`${g.grade}|${g.tanda}`)
        || (t.grades.includes(g.grade) && t.tandas.includes(g.tanda));
    };
    const candidates = (g, subject) => {
      const list = teachers.filter((t) => covers(t, g) && t.subjects.includes(subject));
      return [...list.filter((t) => t.kind === "aula"), ...list.filter((t) => t.kind !== "aula")];
    };
    const busyT = new Map();
    const busyG = new Map();
    const gKey = (g) => `${g.grade}|${g.section}|${g.tanda}`;
    const pushBusy = (map, key, e) => {
      const arr = map.get(key) ?? [];
      arr.push(e);
      map.set(key, arr);
    };
    for (const e of input.existing) {
      if (e.unavailable) continue;
      pushBusy(busyT, e.teacherName, e);
      pushBusy(busyG, gKey(e), e);
    }
    const isFree = (map, key, day, s, en) =>
      !(map.get(key) ?? []).some((x) => x.weekday === day && overlaps(x, { startMin: s, endMin: en }));
    const notes = [];
    const created = [];
    const groups = [...input.groups].sort((a, b) =>
      gradeRank(a.grade) - gradeRank(b.grade)
      || (a.tanda === b.tanda ? 0 : a.tanda === "Matutina" ? -1 : 1)
      || a.section.localeCompare(b.section, "es"));
    for (const g of groups) {
      const key = gKey(g);
      const slots = freeSlotsFor(jornada, g.tanda, levelOf(g.grade));
      const positions = [];
      for (let day = 1; day <= 5; day++) for (const [s, e] of slots) positions.push({ day, s, e });
      const have = new Map();
      for (const e of input.existing) {
        if (e.unavailable || gKey(e) !== key) continue;
        have.set(e.subject, (have.get(e.subject) ?? 0) + 1);
      }
      const need = new Map();
      const dist = scheduleDistribution(g.grade);
      for (const [subj, n] of dist) {
        const left = n - (have.get(subj) ?? 0);
        if (left <= 0) continue;
        if (candidates(g, subj).length === 0) {
          notes.push(`«${subj}» (${g.grade} ${g.tanda}) no se colocó: ninguna maestra la tiene asignada en Maestros para ese grupo.`);
          continue;
        }
        need.set(subj, left);
      }
      const distSubjects = new Set(dist.map(([s]) => s));
      const extras = [];
      for (const t of teachers) {
        if (!covers(t, g)) continue;
        for (const subj of t.subjects) {
          if (distSubjects.has(subj) || extras.includes(subj) || (have.get(subj) ?? 0) > 0) continue;
          extras.push(subj);
        }
      }
      for (const subj of extras) {
        const mine = candidates(g, subj);
        if (mine.length === 0) continue;
        const t0 = mine[0];
        let donor = null;
        let donorNeed = 1;
        for (const [s2, n2] of need) {
          if (n2 > donorNeed && t0.subjects.includes(s2) && candidates(g, s2).includes(t0)) {
            donor = s2; donorNeed = n2;
          }
        }
        if (donor) {
          need.set(donor, donorNeed - 1);
          need.set(subj, 1);
        } else {
          notes.push(`«${subj}» (${g.grade} ${g.tanda}) no se colocó: la semana de ese grupo ya está llena con su distribución.`);
        }
      }
      if (need.size === 0) continue;
      const freePos = positions.filter((p) => isFree(busyG, key, p.day, p.s, p.e));
      const order = [...dist.map(([s]) => s), ...extras];
      const leftMap = new Map(need);
      const seq = [];
      let progressed = true;
      while (seq.length < freePos.length && progressed) {
        progressed = false;
        for (const subj of order) {
          const l = leftMap.get(subj) ?? 0;
          if (l > 0 && seq.length < freePos.length) {
            seq.push(subj);
            leftMap.set(subj, l - 1);
            progressed = true;
          }
        }
      }
      for (const [subj, l] of leftMap) {
        if (l > 0) {
          notes.push(`«${subj}» (${g.grade} ${g.tanda}): ${l} periodo(s) no cupieron en los huecos libres de la jornada de ese grupo.`);
        }
      }
      const seqArr = [...seq];
      const deferred = [];
      const freeTeacherAt = (subj, day, s, e) =>
        candidates(g, subj).find((t) => isFree(busyT, t.name, day, s, e)) ?? null;
      const placeAt = (idx, subj, t) => {
        const p = freePos[idx];
        const entry = {
          grade: g.grade, section: g.section, tanda: g.tanda, weekday: p.day,
          startMin: p.s, endMin: p.e, subject: subj, teacherName: t.name,
          room: t.room ?? null, unavailable: false,
        };
        created.push(entry);
        pushBusy(busyT, t.name, entry);
        pushBusy(busyG, key, entry);
      };
      for (let i = 0; i < seqArr.length; i++) {
        const subj = seqArr[i];
        const p = freePos[i];
        const direct = freeTeacherAt(subj, p.day, p.s, p.e);
        if (direct) { placeAt(i, subj, direct); continue; }
        let swapped = false;
        for (let j = i + 1; j < seqArr.length; j++) {
          const sj = seqArr[j];
          const pj = freePos[j];
          const tHere = freeTeacherAt(sj, p.day, p.s, p.e);
          if (!tHere) continue;
          const tThere = freeTeacherAt(subj, pj.day, pj.s, pj.e);
          if (!tThere) continue;
          seqArr[j] = subj;
          seqArr[i] = sj;
          placeAt(i, sj, tHere);
          swapped = true;
          break;
        }
        if (!swapped) deferred.push(subj);
      }
      if (deferred.length > 0) {
        const emptyIdx = [];
        for (let i = 0; i < seqArr.length; i++) {
          const p = freePos[i];
          if (isFree(busyG, key, p.day, p.s, p.e)) emptyIdx.push(i);
        }
        const stillLeft = [];
        for (const subj of deferred) {
          let placedIt = false;
          for (const idx of emptyIdx) {
            const p = freePos[idx];
            if (!isFree(busyG, key, p.day, p.s, p.e)) continue;
            const t = freeTeacherAt(subj, p.day, p.s, p.e);
            if (!t) continue;
            placeAt(idx, subj, t);
            placedIt = true;
            break;
          }
          if (!placedIt) stillLeft.push(subj);
        }
        const bySubj = new Map();
        for (const s of stillLeft) bySubj.set(s, (bySubj.get(s) ?? 0) + 1);
        for (const [subj, n] of bySubj) {
          const t0 = candidates(g, subj)[0];
          notes.push(`«${subj}» (${g.grade} ${g.tanda}): ${n} periodo(s) quedaron sin colocar: ${t0 ? `«${t0.name}»` : "su maestra"} no puede estar en dos grupos a la vez y no quedó hueco libre en su semana.`);
        }
      }
    }
    return { entries: created, notes };
  }
  // Identidad de CONTENIDO de un bloque de horario (mge-v23): dos
  // bloques son EL MISMO si coinciden en grado+sección+tanda+día+
  // inicio+asignatura+maestra. El aula NO forma parte de la identidad
  // (es opcional: un gemelo con aula y otro sin aula son el mismo
  // bloque) y el fin tampoco (el mismo comienzo con otro fin sigue
  // siendo la misma clase puesta dos veces). La marca «unavailable»
  // («Hora libre») SÍ distingue: un marcador de no-disponibilidad no
  // es una clase y jamás debe colapsar con ella.
  function scheduleDupKey(e) {
    return [e.grade, e.section, e.tanda, e.weekday, e.startMin, e.subject, e.teacherName, e.unavailable ? 1 : 0].join("|");
  }
  // Colapso de bloques duplicados por contenido (mge-v23): conserva
  // UNA copia por identidad de contenido y devuelve las demás en
  // `removed`. Determinista (el conservado depende SOLO del conjunto,
  // no del orden de llegada) e idempotente (colapsar `kept` retira 0).
  // Regla del conservado, en orden: (1) el que tenga aula escrita gana
  // (es el más completo); (2) el que ya tenga uid — ya existe en la
  // nube — gana sobre el recién acuñado en un equipo; (3) entre dos
  // con uid, el lexicográficamente menor (estable entre equipos);
  // (4) el de fin más tarde (el bloque más completo); (5) el id
  // numérico menor (el más antiguo). Lo que NO es duplicado exacto no
  // se toca: la misma asignatura en otra hora u otro día es una clase
  // legítima distinta, y las ediciones manuales se respetan.
  function collapseScheduleDuplicates(entries) {
    const cmp = (a, b) => {
      const ra = a.room && String(a.room).trim() ? 1 : 0;
      const rb = b.room && String(b.room).trim() ? 1 : 0;
      if (ra !== rb) return rb - ra;
      const ua = a.uid ? String(a.uid) : "";
      const ub = b.uid ? String(b.uid) : "";
      if ((ua === "") !== (ub === "")) return ua === "" ? 1 : -1;
      if (ua !== ub) return ua < ub ? -1 : 1;
      if (a.endMin !== b.endMin) return b.endMin - a.endMin;
      return (a.id ?? Number.MAX_SAFE_INTEGER) - (b.id ?? Number.MAX_SAFE_INTEGER);
    };
    const groups = new Map();
    for (const e of entries) {
      const k = scheduleDupKey(e);
      const arr = groups.get(k);
      if (arr) arr.push(e); else groups.set(k, [e]);
    }
    const keeperSet = new Set();
    const removed = [];
    for (const arr of groups.values()) {
      if (arr.length === 1) { keeperSet.add(arr[0]); continue; }
      const sorted = [...arr].sort(cmp);
      keeperSet.add(sorted[0]);
      for (let i = 1; i < sorted.length; i++) removed.push(sorted[i]);
    }
    const kept = entries.filter((e) => keeperSet.has(e));
    return { kept, removed };
  }
  // Resolución de la maestra de un bloque contra las fichas VIVAS
  // (mge-v27): los bloques guardan solo el NOMBRE de su maestra (ningún
  // motor guarda un uid de maestra en el bloque), así que la resolución
  // es por nombre normalizado: sin mayúsculas ni acentos, sin el trato
  // («Profe», «Sor», «Maestra»…) y con coincidencia por palabras — el
  // nombre corto de la ficha («Profe Paola») y el nombre completo del
  // bloque («Yolanda Paola Santos») son la MISMA persona si las palabras
  // del uno están todas en el otro. Sin coincidencia, el bloque es
  // HUÉRFANO: su maestra ya no tiene ficha.
  function teacherNameTokens(name) {
    const HONORIFICS = new Set(["profe", "profesor", "profesora", "maestra", "maestro", "sor", "senor", "senora", "senorita", "lic", "licenciado", "licenciada", "dr", "dra"]);
    return String(name ?? "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .split(/[^a-zñ0-9]+/)
      .filter((w) => w.length > 0 && !HONORIFICS.has(w));
  }
  function teacherNamesMatch(a, b) {
    const ta = teacherNameTokens(a);
    const tb = teacherNameTokens(b);
    if (ta.length === 0 || tb.length === 0) return false;
    const sa = new Set(ta);
    const sb = new Set(tb);
    const subset = (x, y) => [...x].every((t) => y.has(t));
    return subset(sa, sb) || subset(sb, sa);
  }
  // Parte los bloques en VIVOS y HUÉRFANOS (mge-v27): un bloque es
  // huérfano si el nombre de su maestra no resuelve contra NINGUNA ficha
  // viva. Los bloques sin nombre de maestra (marcadores sin titular) se
  // conservan: no se puede atribuir su orfandad a nadie. `orphanNames`
  // trae cada nombre huérfano una sola vez, en orden de aparición, para
  // el aviso «Se retiraron N bloque(s) de maestras que ya no están: …».
  function partitionOrphanBlocks(entries, teacherNames) {
    const kept = [];
    const orphans = [];
    const orphanNames = [];
    for (const e of entries) {
      const tn = String(e.teacherName ?? "").trim();
      if (!tn || teacherNames.some((n) => teacherNamesMatch(tn, n))) { kept.push(e); continue; }
      orphans.push(e);
      if (!orphanNames.includes(tn)) orphanNames.push(tn);
    }
    return { kept, orphans, orphanNames };
  }
  // ¿Esta cuenta tiene ficha de maestra VIVA vinculada? (mge-v27): por
  // el userId guardado en la ficha, o — si la ficha aún espera cuenta —
  // por coincidencia de nombre normalizado con la cuenta. Sin ninguna de
  // las dos, la cuenta de Maestra no ve estudiantes y «Roles y personal»
  // lo avisa en su tarjeta hasta que se cree o se enlace su ficha.
  function userHasLiveTeacher(teachers, user) {
    return teachers.some((t) => t.userId === user.id)
      || teachers.some((t) => t.userId == null && teacherNamesMatch(t.name, user.name));
  }
  // Overrides de movimientos de matrícula (mge-v20): mapa key→
  // {date?, text?, deleted?} guardado como JSON en settings
  // («movement_overrides»), sincronizado como cualquier ajuste.
  function parseMovementOverrides(settingsMap) {
    try {
      const v = JSON.parse(settingsMap["movement_overrides"] ?? "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  }
  // Las puras de v20 quedan accesibles para la batería de paridad.
  if (typeof window !== "undefined") {
    window.__MGE_PURE__ = { DEFAULT_JORNADA, parseJornada, fixedBlocksFor, studentsOfTeacher };
  }
  function parseSchoolYearConfig(settingsMap) {
    const fallback = { startDate: null, primariaCloses: [], inicialCloses: [], internalPeriods: 4, internalCloses: [] };
    const raw = settingsMap["school_year_config"];
    if (!raw) return fallback;
    try {
      const v = JSON.parse(raw);
      const dates = (x) => (Array.isArray(x) ? x.filter((s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s)) : []);
      return {
        startDate: typeof v.startDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.startDate) ? v.startDate : null,
        primariaCloses: dates(v.primariaCloses).slice(0, 4),
        inicialCloses: dates(v.inicialCloses).slice(0, 3),
        internalPeriods: v.internalPeriods === 3 ? 3 : 4,
        internalCloses: dates(v.internalCloses).slice(0, 3),
      };
    } catch { return fallback; }
  }
  // mge-v31 (C2): UNA sola normalización del nombre de usuario en toda
  // validación de acceso: sin espacios, en minúsculas y SIN la «@»
  // inicial — la app muestra los usuarios como «@nombre» y escribirlos
  // tal cual debe entrar igual (en vivo, «@dirauditoria» fue rechazado
  // y «dirauditoria» entró). Registro, entradas (local, nube, respaldo
  // y canje), intentos fallidos y alertas comparten esta misma clave.
  function normUsername(u) {
    return String(u ?? "").trim().toLowerCase().replace(/^@+/, "");
  }
  // Freno B4: tras 5 intentos fallidos seguidos, ese usuario queda
  // bloqueado 15 minutos en este equipo (nunca permanente). Devuelve los
  // minutos que faltan, o 0 si no hay bloqueo vigente.
  function loginLockMinutes(username) {
    const lock = DB.tables.failedLogins.find((f) => f.username === normUsername(username));
    if (lock && lock.attempts >= 5 && nowMs() - lock.lastAt < 15 * 60 * 1000) {
      return Math.max(1, Math.ceil((15 * 60 * 1000 - (nowMs() - lock.lastAt)) / 60000));
    }
    return 0;
  }
  function assertNotLocked(username) {
    const mins = loginLockMinutes(username);
    if (mins > 0) {
      throw new Error(`Demasiados intentos fallidos: este usuario está bloqueado por ${mins} minuto(s) más. La administradora puede desbloquearlo antes desde «Roles y personal».`);
    }
  }
  function groupLabel(s) { return `${s.grade} ${s.section} · ${s.tanda}`; }
  function grupoKeyOf(s) { return `${s.grade}|${s.section}|${s.tanda}`; }
  function parseGroupLabel(label) {
    if (!label) return null;
    const parts = String(label).split(" · ");
    const left = parts[0] ?? ""; const tanda = parts[1] ?? "";
    if (!left || !tanda) return null;
    const idx = left.lastIndexOf(" ");
    if (idx < 0) return null;
    return { grade: left.slice(0, idx), section: left.slice(idx + 1), tanda };
  }
  const sameGroup = (a, b) => !!a && !!b && a.grade === b.grade && a.section === b.section && a.tanda === b.tanda;
  async function sha256Hex(text) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  // mge-v36 (P6): huellas NUEVAS con PBKDF2-SHA256 (WebCrypto),
  // formato versionado «pbkdf2-sha256$iteraciones$hex» para poder
  // subir el costo mañana sin romper nada. Las huellas legadas
  // (SHA-256 de una pasada, sin prefijo) se siguen VERIFICANDO tal
  // cual: el papel vigente, las provisionales ya puestas y las
  // huellas locales de cada equipo no se invalidan; al entrar bien,
  // cacheLocalCredential re-sella la huella local en el formato
  // nuevo. 50 000 iteraciones es el compromiso medido para teléfonos
  // modestos (decenas de ms); el formato guarda el número usado.
  const PBKDF2_ITERATIONS = 50000;
  async function hashPassword(password, salt) {
    try {
      const key = await crypto.subtle.importKey(
        "raw", new TextEncoder().encode(String(password)), "PBKDF2", false, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(String(salt)), iterations: PBKDF2_ITERATIONS },
        key, 256);
      const hex = [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
      return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${hex}`;
    } catch {
      // Sin WebCrypto PBKDF2 (navegador muy viejo): huella legada,
      // jamás quedarse sin poder entrar por el formato.
      return sha256Hex(`${salt}::${password}`);
    }
  }
  async function verifyPassword(password, salt, stored) {
    if (!stored || !salt) return false;
    const s = String(stored);
    if (s.startsWith("pbkdf2-sha256$")) {
      const [, iterRaw, hex] = s.split("$");
      const iterations = Number(iterRaw);
      if (!iterations || !hex) return false;
      try {
        const key = await crypto.subtle.importKey(
          "raw", new TextEncoder().encode(String(password)), "PBKDF2", false, ["deriveBits"]);
        const bits = await crypto.subtle.deriveBits(
          { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(String(salt)), iterations },
          key, 256);
        const got = [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
        return got === hex;
      } catch { return false; }
    }
    return (await sha256Hex(`${salt}::${password}`)) === s;
  }
  const newSalt = () => crypto.randomUUID().replace(/-/g, "");
  const newToken = () => `${crypto.randomUUID()}-${crypto.randomUUID()}`;

  // ------------------------------------------------------------------ base local
  // Tablas (mismas filas que el servidor). Cada fila lleva `updatedAt` (ms):
  // es la marca de la regla «el cambio más reciente gana» al sincronizar.
  const TABLES = ["users", "sessions", "teachers", "students", "attendance", "monthStatus",
    "payments", "moraPayments", "paymentApplications", "achievements", "scheduleEntries", "grades", "calendarEvents",
    "calendarCategories", "crmProspects", "studentMaterials", "historyLog", "importRows",
    "teacherEnrollments", "settings", "staffMembers", "failedLogins",
    // P2/P3: códigos de recuperación (SOLO huellas con sal, jamás texto
    // plano; NO viajan en el respaldo .json) y recordatorios entendidos.
    "recoveryCodes", "reminderAcks"];
  let DB = null; // { tables: {name: [rows]}, seq: {name: n}, tombstones: [{table,id,updatedAt}] }
  const dirty = new Set(); // "tabla:id" pendientes de subir a la nube
  // P22: mientras se siembra el EJEMPLO, nada entra en la cola de subida:
  // los datos de ejemplo son SOLO de este equipo y jamás suben a la nube
  // a mezclarse con los reales (la primera bajada los sustituye).
  let SEEDING = false;

  function emptyDb() {
    const tables = {}; const seq = {};
    for (const t of TABLES) { tables[t] = []; seq[t] = 0; }
    // S-4 (auditoría 2026-11-30): las marcas de agua de bajada y las
    // banderas de migración viven DENTRO de la misma base (IndexedDB),
    // no en localStorage: dos almacenes que se pierden por separado
    // dejaban equipos con tablas vacías y marcas altas (los datos
    // «desaparecían» en ese equipo). `cloudAlerts` guarda las alertas de
    // la nube SOLO para mostrarlas (B4: jamás alimentan el bloqueo).
    return { tables, seq, tombstones: [], pullWm: {}, flags: {}, cloudAlerts: {}, alertTombstones: {}, uidAliases: {}, condemned: {}, quarantined: {}, pushFails: {}, syncDiag: [], authDiag: null };
  }
  // Banderas de pasos únicos (migraciones, deduplicación): viven en la
  // base; el localStorage heredado se respeta como respaldo de lectura.
  function getFlag(name) {
    if (DB?.flags && DB.flags[name]) return true;
    try { return !!localStorage.getItem(name); } catch { return false; }
  }
  function setFlag(name) {
    if (DB) { if (!DB.flags) DB.flags = {}; DB.flags[name] = 1; }
    try { localStorage.setItem(name, "1"); } catch { /* la base manda */ }
    scheduleSave();
  }
  function nextId(table) { DB.seq[table] = (DB.seq[table] ?? 0) + 1; return DB.seq[table]; }
  // C-2 (consolidación 29-11-2026): identidad UNIVERSAL. El id numérico
  // es solo local (cada equipo numera por su cuenta: el «5» de un equipo
  // no es el «5» de otro) y usarlo como docId en la nube hacía que dos
  // equipos se PISARAN el mismo documento — la raíz del «21 vs 18» del
  // Punto 22. Estas tablas llevan además un `uid` (UUID) que SÍ es su
  // identidad en la nube: el docId pasa a ser el uid y dos registros
  // distintos jamás comparten documento. Las tablas de clave natural
  // compuesta (asistencia, notas, cobros por mes, materiales,
  // entendidos, conteos) no lo necesitan: su clave ya es universal.
  const UID_TABLES = new Set(["teachers", "students", "achievements", "scheduleEntries", "calendarEvents", "crmProspects", "importRows", "staffMembers", "payments", "moraPayments", "paymentApplications", "historyLog"]);
  function insertRow(table, row) {
    if (row.id == null) row.id = nextId(table);
    else DB.seq[table] = Math.max(DB.seq[table] ?? 0, row.id);
    if (row.updatedAt == null) row.updatedAt = nowMs();
    if (UID_TABLES.has(table) && row.uid == null) {
      // Estudiantes y maestras nacen con identidad POR CONTENIDO (S-1):
      // el mismo registro creado/restaurado en dos equipos recibe el
      // MISMO uid en ambos, y la nube lo guarda una sola vez.
      row.uid = naturalUidFor(table, row) ?? crypto.randomUUID();
    }
    // mge-v31 (B): si el uid determinista de esta fila tiene una tumba
    // pendiente (su generación anterior se borró en esta misma acción
    // — p. ej. la re-aplicación de un pago borra y recrea sus
    // aplicaciones), la fila nueva nace ESTRICTAMENTE más reciente que
    // su tumba: con marcas empatadas la nube conserva la tumba y la
    // fila viva se marca «resuelta» sin aterrizar jamás — el pago
    // quedaría sin aplicaciones en la nube aunque este equipo las ve
    // perfectas.
    if (row.uid != null) {
      for (const t of DB.tombstones) {
        if (t.table === table && t.uid === row.uid && (row.updatedAt ?? 0) <= (t.updatedAt ?? 0)) {
          row.updatedAt = (t.updatedAt ?? 0) + 1;
        }
      }
    }
    // mge-v31 (B): una aplicación de pago con la identidad determinista
    // (pago, mes) YA presente en la tabla no nace dos veces: el
    // reintento/la re-aplicación ACTUALIZA la misma fila (su monto
    // vigente) y la vuelve a marcar para subir — el documento de la
    // nube es el mismo y el abono jamás se duplica en este equipo.
    if (table === "paymentApplications" && row.uid != null) {
      const existing = DB.tables[table].find((r) => r.uid === row.uid);
      if (existing) {
        existing.studentId = row.studentId;
        existing.amount = row.amount;
        existing.updatedAt = nowMs();
        markDirty(table, existing.id);
        return existing;
      }
    }
    DB.tables[table].push(row);
    markDirty(table, row.id);
    return row;
  }
  function updateRow(table, id, fields) {
    const row = DB.tables[table].find((r) => r.id === id);
    if (!row) return null;
    Object.assign(row, fields);
    row.updatedAt = nowMs();
    markDirty(table, id);
    return row;
  }
  function deleteRow(table, id, opts = {}) {
    const i = DB.tables[table].findIndex((r) => (table === "studentMaterials" ? r.studentId === id : r.id === id));
    if (i === -1) return;
    const [row] = DB.tables[table].splice(i, 1);
    // El docId de la nube se calcula con la fila todavía viva (algunas
    // colecciones se nombran por claves compuestas, no por el id local).
    let docId = null;
    try { const m = mapFor(table); if (m && row) docId = m.docId(row); } catch { docId = null; }
    // mge-v22 (blindaje): la tumba nace SELLADA. «explicit» = acción
    // expresa y puntual de la administradora/directora sobre ESE
    // registro (borrar un estudiante, eliminar una maestra, vaciar el
    // año, carga inicial real). «ex: 1» = la víctima era de ejemplo (o
    // hija de un estudiante de ejemplo). Solo las tumbas con uno de
    // estos sellos pueden matar a un registro NO-ejemplo en otro
    // equipo; las demás solo valen contra filas de ejemplo.
    let ex = 0;
    if (row) {
      if (row.isExample === 1) ex = 1;
      else if (table !== "students" && table !== "teachers" && row.studentId != null) {
        const owner = findRow("students", row.studentId);
        if (owner && owner.isExample === 1) ex = 1;
      }
    }
    DB.tombstones.push({ table, id, docId, uid: row?.uid ?? null, updatedAt: nowMs(), ...(opts.explicit ? { explicit: true } : {}), ...(ex ? { ex: 1 } : {}) });
    // La cola se identifica por la IDENTIDAD del registro (su uid en las
    // tablas C-2), no por el número local: un mismo registro jamás ocupa
    // dos entradas aunque su número local se remapee en una fusión.
    // v29 (CAUSA RAÍZ, fantasma +2): las tablas SOLO LOCALES (sesiones,
    // cuentas-espejo, códigos…) jamás entran en la cola de la nube —
    // antes cada «cerrar sesión + entrar» sumaba DOS claves fantasma
    // («sessions:N» y «del:sessions:N») que ningún empuje podía
    // resolver en un equipo sin sesión de nube activa, y el contador
    // «Sin subir» crecía +2 por entrada para siempre.
    if (mapFor(table)) dirty.add(`del:${table}:${row?.uid && UID_TABLES.has(table) ? `u${row.uid}` : id}`);
    scheduleSave();
    schedulePush();
  }
  // Clave de la cola de subida para una fila: en las tablas con identidad
  // universal (C-2) manda el uid; en el resto, la clave de siempre.
  function dirtyKeyFor(table, id) {
    if (UID_TABLES.has(table)) {
      const row = findRow(table, id);
      if (row?.uid) return `${table}:u${row.uid}`;
    }
    return `${table}:${id}`;
  }
  function markDirty(table, id) {
    // v29: solo se encola lo que la nube conoce (mapFor != null). Las
    // tablas locales (users, sessions, recoveryCodes, failedLogins,
    // teacherEnrollments, filas sueltas de settings) se guardan en el
    // equipo y NUNCA cuentan como «sin subir»: eran las claves
    // fantasma que inflaban la cola +2 por cada entrada de cualquier
    // rol cuyo empuje no corriera hasta el final.
    if (!SEEDING && mapFor(table)) { dirty.add(dirtyKeyFor(table, id)); schedulePush(); }
    scheduleSave();
  }
  function findRow(table, id) { return DB.tables[table].find((r) => r.id === id) ?? null; }

  // Persistencia: IndexedDB (principal) con respaldo en localStorage.
  const IDB_NAME = "mge-autonoma"; const LS_KEY = "mge_local_db_v1";
  let idb = null;
  function idbOpen() {
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => { req.result.createObjectStore("kv"); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch { resolve(null); }
    });
  }
  function idbSet(key, value) {
    return new Promise((resolve) => {
      if (!idb) return resolve(false);
      try {
        const tx = idb.transaction("kv", "readwrite");
        tx.objectStore("kv").put(value, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch { resolve(false); }
    });
  }
  function idbGet(key) {
    return new Promise((resolve) => {
      if (!idb) return resolve(null);
      try {
        const req = idb.transaction("kv", "readonly").objectStore("kv").get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
      } catch { resolve(null); }
    });
  }
  let saveTimer = null;
  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; void persistDb(); }, 120);
  }
  // mge-v34: persistencia inmediata para hechos de identidad (adopción
  // de uid, huella nueva, salida): si la app se cierra en el acto, la
  // foto no puede resucitar la identidad/clave anterior al reabrir.
  function persistDbNow() {
    if (!DB) return;
    try { localStorage.setItem(LS_KEY, JSON.stringify({ ...DB, pending: [...dirty] })); } catch { /* sin espacio */ }
    void persistDb();
  }
  async function persistDb() {
    if (!DB) return;
    // LIMPIEZA REANUDABLE (mge-v13): la cola de subida viaja DENTRO de la
    // foto guardada. Hasta v12 la cola era solo memoria: una recarga a
    // mitad de una sincronización larga (la limpieza de la nube heredada
    // del bucle: ~850 operaciones a ~2/s) la borraba entera, y al
    // rearrancar el trabajo se volvía a derivar desde cero — el contador
    // «sin subir» SALTABA hacia arriba (en vivo: 729 → recarga → 808).
    // Con la cola persistida, cada operación completada sale de la foto
    // en cuanto se guarda y cada pendiente sobrevive a la recarga: el
    // contador tras recargar es ≤ el de al cerrar, siempre.
    const raw = JSON.stringify({ ...DB, pending: [...dirty] });
    const ok = await idbSet("db", raw);
    if (!ok) { try { localStorage.setItem(LS_KEY, raw); } catch { /* sin espacio: sigue en memoria */ } }
  }
  // AUTO-SANEO DE LA COLA (auditoría 2026-11-30, S-5): la cola guardada
  // en la foto se compacta AL CARGAR, antes de cualquier subida: fuera
  // las claves malformadas, las de tablas que ya no sincronizan, las
  // «del:» sin tumba que las respalde, las de registros que ya no
  // existen (zombis) y las duplicadas del mismo registro (la forma
  // numérica y la forma uid cuentan una sola vez). Una base enferma con
  // ~25 mil claves queda reducida a su trabajo real antes de subir.
  let queueSanitizeReport = null;
  function sanitizeDirtyQueue(recordReport = true) {
    if (!DB) return;
    const before = dirty.size;
    if (before === 0) { if (recordReport) queueSanitizeReport = { before: 0, after: 0 }; return; }
    // ÍNDICES POR TABLA, construidos UNA sola vez (mge-v18): la primera
    // versión resolvía CADA clave con barridos completos de su tabla
    // (en las tablas con findBy, construyendo la clave de texto de cada
    // fila en cada barrido). Medido en el arnés de base enferma: 11,3 s
    // de bloqueo antes de la primera pintura con ~25 mil claves y ~21
    // mil filas — en el teléfono de la dueña, la pantalla de carga
    // tardó ~66 s. Con índices, el saneamiento entero es O(claves +
    // filas) y baja a decenas de milisegundos.
    const indexCache = new Map();
    const indexFor = (table) => {
      let idx = indexCache.get(table);
      if (idx) return idx;
      idx = { byUid: new Map(), byId: new Map(), byKey: new Map() };
      const map = mapFor(table);
      for (const r of DB.tables[table] ?? []) {
        if (r.uid != null && !idx.byUid.has(String(r.uid))) idx.byUid.set(String(r.uid), r);
        if (r.id != null && !idx.byId.has(String(r.id))) idx.byId.set(String(r.id), r);
        if (map) { try { const k = String(map.keyOf(r)); if (!idx.byKey.has(k)) idx.byKey.set(k, r); } catch { /* fila incompleta: no indexa */ } }
      }
      indexCache.set(table, idx);
      return idx;
    };
    const tombByUid = new Set();
    const tombById = new Set();
    for (const t of DB.tombstones) {
      if (t.uid != null) tombByUid.add(`${t.table}|${t.uid}`);
      tombById.add(`${t.table}|${t.id}`);
    }
    const kept = new Set();
    const canonicalSeen = new Set();
    for (const key of [...dirty]) {
      if (key === "settings:general" || key === "calendarCategories:all" || key === "studentMaterials:all") { kept.add(key); continue; }
      if (key.startsWith("del:")) {
        const [, table, idStr] = key.split(":");
        const hasTomb = idStr?.startsWith("u")
          ? tombByUid.has(`${table}|${idStr.slice(1)}`)
          : tombById.has(`${table}|${idStr}`);
        if (hasTomb) kept.add(key);
        continue;
      }
      const idx = key.indexOf(":");
      if (idx < 1) continue; // malformada
      const table = key.slice(0, idx);
      const rest = key.slice(idx + 1);
      const map = mapFor(table);
      if (!map) continue; // tabla que ya no sincroniza como viva
      const tIdx = indexFor(table);
      let row = null;
      if (rest.startsWith("u")) row = tIdx.byUid.get(rest.slice(1)) ?? null;
      else if (map.table === "studentMaterials") row = tIdx.byKey.get(rest) ?? null;
      else if (map.findBy) row = tIdx.byKey.get(rest) ?? tIdx.byId.get(rest) ?? null;
      else row = tIdx.byId.get(rest) ?? null;
      if (!row) continue; // zombi: el registro ya no existe en este equipo
      const canonical = dirtyKeyFor(table, row.id);
      if (canonicalSeen.has(canonical)) continue; // duplicada del mismo registro
      canonicalSeen.add(canonical);
      kept.add(canonical);
    }
    dirty.clear();
    for (const k of kept) dirty.add(k);
    // El REPORTE es el del saneamiento AL CARGAR (contrato del arnés
    // queue-audit): los re-saneamientos posteriores (limpieza de
    // arranque, pasada de limpieza) compactan la cola en silencio —
    // el contador «Sin subir» lee el tamaño vivo, no este reporte.
    if (recordReport) queueSanitizeReport = { before, after: dirty.size };
    if (dirty.size !== before) scheduleSave();
  }
  // PODA SEGURA DE TUMBAS (I-2): las tumbas confirmadas se retiran al
  // subir (ver pushDirty); aquí se podan solo las de más de 30 días que
  // ya no tienen ninguna subida pendiente que las respalde.
  function pruneTombstones() {
    if (!DB || !Array.isArray(DB.tombstones)) return;
    const cutoff = nowMs() - 30 * 24 * 3600 * 1000;
    const pendingDel = new Set([...dirty].filter((k) => k.startsWith("del:")));
    DB.tombstones = DB.tombstones.filter((t) => {
      if ((t.updatedAt ?? 0) >= cutoff) return true;
      const keyUid = t.uid ? `del:${t.table}:u${t.uid}` : null;
      const keyId = `del:${t.table}:${t.id}`;
      return (keyUid !== null && pendingDel.has(keyUid)) || pendingDel.has(keyId);
    });
    // La memoria de condenados (arreglo 2, mge-v19) se poda con el
    // mismo criterio: una condena cuya tumba ya se confirmó en la nube
    // (la tumba salió de la foto al resolverse) y que ya no tiene clave
    // pendiente cumplió su trabajo — el documento quedó marcado
    // borrado en la nube y no vuelve como vivo.
    if (DB.condemned && typeof DB.condemned === "object") {
      for (const k of Object.keys(DB.condemned)) {
        const sep = k.lastIndexOf("|");
        if (sep < 1) { delete DB.condemned[k]; continue; }
        const tbl = k.slice(0, sep); const uid = k.slice(sep + 1);
        const hasTomb = DB.tombstones.some((t) => t.table === tbl && t.uid === uid);
        if (!hasTomb && !dirty.has(`del:${tbl}:u${uid}`)) delete DB.condemned[k];
      }
    }
  }
  // ── MEMORIA DE PERDEDORES YA CONDENADOS (arreglo 2, mge-v19) ──────
  // La fusión no recordaba qué copias perdedoras ya había condenado:
  // cada bajada del mismo documento duplicado (la foto inicial de los
  // oyentes lo re-trae en CADA arranque) volvía a fabricar su tumba y
  // sus dos claves — el «+246 por refresco» del equipo real. Ahora,
  // antes de generar tumba + claves por un choque de identidad, se
  // consulta (a) el conjunto PERSISTIDO de uids ya condenados y
  // (b) las tumbas existentes POR DOCID (no solo por id local: varias
  // tumbas hermanas del mismo documento compartían clave y solo una
  // se procesaba por pasada; las demás quedaban huérfanas y su
  // documento sobrevivía en la nube). Si el documento ya está
  // condenado y su tumba sigue pendiente, no se genera NADA nuevo.
  function tombKeyOf(t) { return t.uid ? `del:${t.table}:u${t.uid}` : `del:${t.table}:${t.id}`; }
  function loserCondemned(table, docId, uid) {
    if (!DB) return false;
    for (const t of DB.tombstones ?? []) {
      if (t.table !== table) continue;
      if ((docId && t.docId === docId) || (uid && t.uid === uid)) {
        if (dirty.has(tombKeyOf(t))) return true;
      }
    }
    if (uid && DB.condemned && DB.condemned[`${table}|${uid}`] && dirty.has(`del:${table}:u${uid}`)) return true;
    return false;
  }
  function condemnLoser(table, id, docId, uid, loserIsExample = false) {
    // Registra la condena UNA sola vez por documento: ni tumbas
    // duplicadas para el mismo docId/uid, ni claves repetidas.
    // mge-v22: la tumba de choque nace marcada «via: "clash"» y con el
    // sello «ex: 1» si el perdedor era de ejemplo. Una condena de
    // choque es segura por construcción: el documento ganador EXISTE
    // en la nube (es el que llegó, o la fila que se republica al
    // fusionar), así que el registro sobrevive en todos los equipos
    // aunque esta tumba se obedezca — por eso el silencio del modo
    // ejemplo (pushDirty) no la cubre.
    const already = (DB.tombstones ?? []).some((t) => t.table === table
      && ((docId && t.docId === docId) || (uid && t.uid === uid)));
    if (!already) DB.tombstones.push({ table, id, docId, uid: uid ?? null, updatedAt: nowMs(), via: "clash", ...(loserIsExample ? { ex: 1 } : {}) });
    if (uid) { if (!DB.condemned) DB.condemned = {}; DB.condemned[`${table}|${uid}`] = nowMs(); }
  }
  let dbReadyResolve;
  const dbReady = new Promise((r) => { dbReadyResolve = r; });
  (async function initDb() {
    idb = await idbOpen();
    let raw = await idbGet("db");
    if (!raw) { try { raw = localStorage.getItem(LS_KEY); } catch { raw = null; } }
    if (raw) {
      try { DB = JSON.parse(raw); } catch { DB = null; }
    }
    if (!DB || typeof DB !== "object" || !DB.tables) DB = emptyDb();
    for (const t of TABLES) { if (!Array.isArray(DB.tables[t])) DB.tables[t] = []; if (typeof DB.seq[t] !== "number") DB.seq[t] = DB.tables[t].reduce((m, r) => Math.max(m, r.id ?? 0), 0); }
    if (!Array.isArray(DB.tombstones)) DB.tombstones = [];
    if (!DB.uidAliases || typeof DB.uidAliases !== "object") DB.uidAliases = {};
    if (!DB.pullWm || typeof DB.pullWm !== "object") DB.pullWm = {};
    if (!DB.flags || typeof DB.flags !== "object") DB.flags = {};
    if (!DB.cloudAlerts || typeof DB.cloudAlerts !== "object") DB.cloudAlerts = {};
    // mge-v32: tumbas de alertas descartadas (clave normalizada → hora
    // del descarte): la bajada no resucita una alerta ya descartada
    // aunque su documento legado siga un tiempo en la nube.
    if (!DB.alertTombstones || typeof DB.alertTombstones !== "object") DB.alertTombstones = {};
    if (!DB.condemned || typeof DB.condemned !== "object") DB.condemned = {};
    // v28 (D1): cuarentena de escrituras rechazadas de forma permanente
    // y su conteo de rechazos por clave (ver notePushRejection).
    if (!DB.quarantined || typeof DB.quarantined !== "object") DB.quarantined = {};
    if (!DB.pushFails || typeof DB.pushFails !== "object") DB.pushFails = {};
    // v29 (MANDATO 1): registro de diagnóstico persistente — cada
    // escritura/lectura de nube que falla guarda su error REAL (código
    // de Firestore/Auth, colección, documento, intentos), para que la
    // causa se vea en «Roles y personal → Diagnóstico de
    // sincronización» en vez de traducirse a «revisa tu conexión».
    if (!Array.isArray(DB.syncDiag)) DB.syncDiag = [];
    if (DB.authDiag === undefined) DB.authDiag = null;
    // Migración S-4: las marcas de agua heredadas de localStorage se
    // adoptan una sola vez (la mayor de cada colección) y desde aquí
    // viven en la base; la variable del motor apunta al objeto de la base.
    try {
      const legacyWm = JSON.parse(localStorage.getItem("mge_pullwm_v1") ?? "{}");
      if (legacyWm && typeof legacyWm === "object") {
        for (const [k, v] of Object.entries(legacyWm)) {
          if (typeof v === "number" && (DB.pullWm[k] ?? 0) < v) DB.pullWm[k] = v;
        }
      }
    } catch { /* sin marcas heredadas */ }
    pullWm = DB.pullWm;
    // MARCAS IMPOSIBLES (mge-v18): una marca de agua por encima de
    // «ahora» (+5 min de holgura por relojes distintos entre equipos)
    // solo puede ser veneno de un reloj adelantado en la era del bucle:
    // con ella, la bajada incremental no trae NADA jamás (todo lo real
    // es «más viejo» que la marca) y el equipo se queda sordo — los
    // registros «desaparecen» de este equipo aunque la nube los tenga.
    // Se reinicia a 0: la próxima bajada es completa y la fusión por
    // contenido (LWW) la hace segura.
    const wmCeil = nowMs() + 5 * 60 * 1000;
    for (const k of Object.keys(DB.pullWm)) {
      if (typeof DB.pullWm[k] !== "number" || !(DB.pullWm[k] >= 0) || DB.pullWm[k] > wmCeil) DB.pullWm[k] = 0;
    }
    // La cola de subida guardada en la foto vuelve a la memoria: es el
    // trabajo que quedó pendiente al cerrar/recargar (ver persistDb).
    if (Array.isArray(DB.pending)) {
      for (const k of DB.pending) if (typeof k === "string") dirty.add(k);
    }
    delete DB.pending;
    // La cola se AUTO-SANEA al cargar (S-5) y las tumbas viejas sin
    // respaldo se podan (I-2) antes de que nada intente subir.
    sanitizeDirtyQueue();
    pruneTombstones();
    // Reparación (corrección P13/P14): una versión anterior fusionaba los
    // documentos de la colección compartida «pagos» sin distinguir el
    // tipo, y una mora podía colarse como fila de pago sin montos
    // (totales «RD$NaN» y líneas duplicadas). Se retiran esas filas
    // fantasma: un pago de verdad siempre trae conceptos y montos
    // numéricos; una mora de verdad siempre trae su mes de origen.
    DB.tables.payments = DB.tables.payments.filter((p) => p && p.concepts != null);
    for (const p of DB.tables.payments) {
      p.amountMonthly = Number(p.amountMonthly) || 0;
      p.amountMora = Number(p.amountMora) || 0;
      p.amountExtra = Number(p.amountExtra) || 0;
      // mge-v37: si el pago trae desglose por concepto, la suma de
      // amountExtra es la del desglose (un equipo viejo pudo guardar
      // la fila sin conocer el campo; el desglose es la verdad).
      const extras = parseExtraAmounts(p.extraAmounts);
      if (extras.length > 0) p.amountExtra = extras.reduce((a, e) => a + e.amount, 0);
    }
    DB.tables.moraPayments = DB.tables.moraPayments.filter((m) => m && m.originYear != null && m.originMonth != null);
    for (const m of DB.tables.moraPayments) m.amount = Number(m.amount) || 0;
    dbReadyResolve();
    // LIMPIEZA DE ARRANQUE DIFERIDA (mge-v18): la deduplicación por
    // contenido corre DESPUÉS de liberar la entrada (la primera pintura
    // manda: en la base enferma de la dueña, hacerlo antes de responder
    // sumaba su coste a la pantalla de carga). Va en trozos que ceden
    // el hilo, sin tumbas (la convergencia con la nube la completan la
    // fusión por clave natural de la bajada y la pasada de la entrada,
    // que ya no encuentra copias locales) y al terminar re-sanea la
    // cola: las claves de las copias colapsadas quedan zombi, salen, y
    // el distintivo «Sin subir» pasa a mostrar el pendiente REAL.
    void bootCleanup();
  })();

  // ------------------------------------------------------------------ ajustes
  function getSettingsMap() {
    const out = {};
    for (const r of DB.tables.settings) out[r.key] = r.value;
    return out;
  }
  function setSetting(key, value) {
    const row = DB.tables.settings.find((r) => r.key === key);
    if (row) { row.value = value; row.updatedAt = nowMs(); }
    else insertRow("settings", { key, value });
    // P22: sembrando el ejemplo, los ajustes por defecto de ESTE equipo no
    // se empujan: un equipo nuevo no puede pisar los precios de la nube.
    if (!SEEDING) { dirty.add("settings:general"); schedulePush(); }
    scheduleSave();
  }
  // Borra una clave de settings (mge-v20: «jornada» y
  // «movement_overrides» al vaciar el año) marcando el documento
  // general como pendiente de subir, como cualquier ajuste.
  function deleteSetting(key) {
    const i = DB.tables.settings.findIndex((r) => r.key === key);
    if (i === -1) return;
    DB.tables.settings.splice(i, 1);
    // La marca del documento general de la nube es la de la fila MÁS
    // reciente: si el borrado no la sube, el documento guardado (más
    // nuevo que todas las filas que quedan) «gana» al empujar y la
    // clave borrada resucita desde la nube. El borrado re-sella el
    // documento tocando la marca de las filas restantes (sus valores
    // no cambian).
    const stamp = nowMs();
    for (const r of DB.tables.settings) r.updatedAt = stamp;
    if (!SEEDING) { dirty.add("settings:general"); schedulePush(); }
    scheduleSave();
  }
  // Al adoptar el documento general de la nube, las claves de v20 que
  // la nube YA NO trae quedan borradas también aquí (si este equipo
  // no tiene un cambio de ajustes aún sin subir que las defienda):
  // sin esto, un vaciado en otro equipo jamás retiraba la jornada ni
  // los overrides de este. Las demás claves conservan la fusión
  // aditiva de siempre.
  function pruneV20Settings(values) {
    if (dirty.has("settings:general")) return;
    for (const k of ["jornada", "movement_overrides"]) {
      if (values && typeof values === "object" && k in values) continue;
      const i = DB.tables.settings.findIndex((r) => r.key === k);
      if (i !== -1) { DB.tables.settings.splice(i, 1); scheduleSave(); }
    }
  }

  // Historial de precios de Cobros (P13): cada mes se debe a los precios
  // vigentes el día 1 de ese mes. «price_history» (JSON en settings)
  // guarda cada cambio con el primer mes al que aplica; un cambio rige
  // desde el mes siguiente (o este mes si se guarda el día 1) y NUNCA
  // re-precia meses anteriores. Sin historial, la base es el precio
  // actual desde el inicio de Cobros.
  function parsePriceHistory(settingsMap) {
    const cuota = Number(settingsMap["cuota"] ?? "3000") || 3000;
    const mora = Number(settingsMap["mora"] ?? "200") || 200;
    const base = [{ desde: settingsMap["cobros_start"] ?? "2026-10", cuota, mora }];
    const raw = settingsMap["price_history"];
    if (!raw) return base;
    try {
      const v = JSON.parse(raw);
      if (!Array.isArray(v)) return base;
      const pts = v.filter((p) => p && typeof p === "object" && typeof p.desde === "string"
        && /^\d{4}-\d{2}$/.test(p.desde) && Number.isFinite(p.cuota) && Number.isFinite(p.mora));
      return pts.length > 0 ? [...pts].sort((a, b) => a.desde.localeCompare(b.desde)) : base;
    } catch { return base; }
  }
  function priceForMonthSA(history, year, month) {
    const key = `${year}-${String(month).padStart(2, "0")}`;
    let current;
    for (const p of history) { if (p.desde <= key) current = p; else break; }
    const chosen = current ?? history[0];
    return chosen ? { cuota: chosen.cuota, mora: chosen.mora } : { cuota: 3000, mora: 200 };
  }
  function priceChangeEffectiveFrom(now = new Date()) {
    const y = now.getFullYear();
    const m = now.getMonth() + 1;
    if (now.getDate() === 1) return `${y}-${String(m).padStart(2, "0")}`;
    const nm = m === 12 ? 1 : m + 1;
    const ny = m === 12 ? y + 1 : y;
    return `${ny}-${String(nm).padStart(2, "0")}`;
  }

  // Reparto de la mensualidad por selección (P18, 2026-11-30): espejo
  // EXACTO de client/src/lib.ts y del servidor (la batería de paridad
  // enfrenta estas funciones en los tres motores). La administradora
  // elige los meses que un pago de Mensualidad cubre; el dinero se
  // reparte solo entre los marcados, en orden cronológico, cada mes
  // hasta su cuota histórica; el excedente continúa por los meses
  // siguientes. Sin selección, reparto automático P17 de siempre.
  function planMonthlyApplications(amount, selected, months, confineToSelection = false) {
    const idx = (y, m) => y * 12 + (m - 1);
    const dueByIdx = new Map(months.map((c) => [idx(c.year, c.month), c]));
    const plan = [];
    let remaining = Math.max(0, Math.floor(amount));
    const served = new Set();
    const serve = (i) => {
      if (remaining <= 0) return;
      const c = dueByIdx.get(i);
      if (!c || c.due <= 0 || served.has(i)) return;
      const put = Math.min(remaining, c.due);
      if (put > 0) {
        plan.push({ year: c.year, month: c.month, amount: put });
        remaining -= put;
        served.add(i);
      }
    };
    const sel = [...new Set(selected.map((s) => idx(s.year, s.month)))].sort((a, b) => a - b);
    for (const i of sel) serve(i);
    if (remaining > 0 && !confineToSelection) {
      const from = sel.length > 0 ? (sel[sel.length - 1] ?? 0) + 1 : Number.NEGATIVE_INFINITY;
      const ordered = [...dueByIdx.keys()].sort((a, b) => a - b);
      for (const i of ordered) if (i >= from) serve(i);
    }
    return plan;
  }
  function buildMonthlyPlan(input) {
    const idx = (y, m) => y * 12 + (m - 1);
    const [csY = 2026, csM = 10] = input.cobrosStart.split("-").map(Number);
    const floorIdx = (csM >= 9 ? csY : csY - 1) * 12 + 8;
    let startIdx = idx(csY, csM);
    const lowerStartTo = (yy, mm) => {
      const i = idx(yy, mm);
      if (i < startIdx) startIdx = Math.max(i, floorIdx);
    };
    const [fY = 0, fM = 0] = input.firstMonth ? input.firstMonth.split("-").map(Number) : [];
    if (input.firstMonth && fY > 0) lowerStartTo(fY, fM);
    for (const r of input.recordMonths) lowerStartTo(r.year, r.month);
    const targetIdx = idx(input.targetYear, input.targetMonth);
    const selected = input.selected && input.selected.length > 0 ? input.selected : null;
    const selIdx = selected ? selected.map((s) => idx(s.year, s.month)) : [];
    let walkStart = startIdx;
    if (walkStart > targetIdx) walkStart = targetIdx;
    if (selIdx.length > 0) walkStart = Math.min(walkStart, Math.max(Math.min(...selIdx), floorIdx));
    let walkEnd = Math.max(walkStart + 47, targetIdx + 24);
    if (selIdx.length > 0) walkEnd = Math.max(walkEnd, Math.max(...selIdx) + 24);
    const selSet = new Set(selIdx);
    const beforeFirst = (yy, mm) =>
      input.firstMonth !== null && fY > 0 && (yy < fY || (yy === fY && mm < fM));
    const months = [];
    const dueByKey = {};
    for (let i = walkStart; i <= walkEnd; i++) {
      const y = Math.floor(i / 12);
      const m = (i % 12) + 1;
      const express = selected ? selSet.has(i) : i === targetIdx;
      const due = beforeFirst(y, m) && !express
        ? 0
        : Math.max(0, input.cuotaOf(y, m) - input.appliedOf(y, m));
      months.push({ year: y, month: m, due });
      dueByKey[`${y}-${m}`] = due;
    }
    return { applications: planMonthlyApplications(input.amount, selected ?? [], months, input.confineToSelection === true && selected !== null), dueByKey };
  }
  // Plan de aplicación de UN pago a partir de las filas vigentes del
  // estudiante (en una edición, las del pago editado ya descontadas).
  function planForPaymentSA(opts) {
    const appliedOf = (y, m) => {
      const cuotaM = priceForMonthSA(opts.history, y, m).cuota;
      const ms = opts.msRows.find((r) => r.studentId === opts.studentId && r.year === y && r.month === m);
      if (ms?.status === "Pagado") return cuotaM;
      const sum = opts.appRows
        .filter((a) => a.year === y && a.month === m)
        .reduce((acc, a) => acc + (Number(a.amount) || 0), 0);
      return Math.min(cuotaM, sum);
    };
    return buildMonthlyPlan({
      amount: opts.amount,
      selected: opts.selected,
      targetYear: opts.targetYear,
      targetMonth: opts.targetMonth,
      cobrosStart: opts.cobrosStart,
      firstMonth: opts.firstMonthStr,
      recordMonths: [
        ...opts.msRows.map((r) => ({ year: r.year, month: r.month })),
        ...opts.appRows.map((r) => ({ year: r.year, month: r.month })),
      ],
      appliedOf,
      cuotaOf: (y, m) => priceForMonthSA(opts.history, y, m).cuota,
      confineToSelection: opts.confineToSelection === true,
    });
  }
  // Aplica un plan ya calculado a las tablas locales: inserta las
  // aplicaciones y marca «Pagado» los meses que el pago completa.
  function applyMonthlyPlanSA(opts) {
    for (const app of opts.plan.applications) {
      insertRow("paymentApplications", { paymentId: opts.paymentId, studentId: opts.studentId, year: app.year, month: app.month, amount: app.amount });
      const due = opts.plan.dueByKey[`${app.year}-${app.month}`] ?? 0;
      if (due > 0 && app.amount >= due) {
        const existing = DB.tables.monthStatus.find((r) => r.studentId === opts.studentId && r.year === app.year && r.month === app.month);
        if (existing) updateRow("monthStatus", existing.id, { status: "Pagado", payDate: opts.payDate });
        else insertRow("monthStatus", { studentId: opts.studentId, year: app.year, month: app.month, status: "Pagado", payDate: opts.payDate, moraFrom: null, moraTo: null });
      }
    }
  }
  // Aplica el monto manual de mora de un pago, de la más antigua a la
  // más reciente, registrada en su mes de origen (espejo del servidor).
  function applyMoraSA(opts) {
    let remaining = opts.amountMora ?? 0;
    for (const pm of opts.pendingMora ?? []) {
      if (remaining <= 0) break;
      const pay = Math.min(remaining, pm.amount);
      if (pay <= 0) continue;
      insertRow("moraPayments", { studentId: opts.studentId, originYear: pm.originYear, originMonth: pm.originMonth, amount: pay, payDate: opts.payDate, paymentId: opts.paymentId });
      remaining -= pay;
      if (pay >= pm.amount) {
        const msRow = DB.tables.monthStatus.find((mm) => mm.studentId === opts.studentId && mm.year === pm.originYear && mm.month === pm.originMonth);
        if (msRow) updateRow("monthStatus", msRow.id, { moraTo: opts.payDate });
      }
    }
  }

  // ------------------------------------------------------------------ semilla de ejemplo
  // La MISMA semilla determinista de la versión de Muse (127 estudiantes de
  // ejemplo, 8 maestras, horario, calendario, CRM, pagos y asistencia de
  // muestra). NUNCA siembra cuentas: cada persona se registra ella misma.
  function mulberry32(seed) {
    return function () {
      let t = (seed += 0x6d2b79f5);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const GROUPS = [
    { grade: "Pre-Kínder", level: "Inicial", tanda: "Matutina" },
    { grade: "Pre-Kínder", level: "Inicial", tanda: "Vespertina" },
    { grade: "Kínder", level: "Inicial", tanda: "Matutina" },
    { grade: "Kínder", level: "Inicial", tanda: "Vespertina" },
    { grade: "Pre-Primero", level: "Inicial", tanda: "Matutina" },
    { grade: "Pre-Primero", level: "Inicial", tanda: "Vespertina" },
    { grade: "1.º", level: "Primaria", tanda: "Matutina" },
    { grade: "1.º", level: "Primaria", tanda: "Vespertina" },
    { grade: "2.º", level: "Primaria", tanda: "Matutina" },
    { grade: "3.º", level: "Primaria", tanda: "Matutina" },
    { grade: "3.º", level: "Primaria", tanda: "Vespertina" },
    { grade: "4.º", level: "Primaria", tanda: "Vespertina" },
    { grade: "5.º", level: "Primaria", tanda: "Matutina" },
  ];
  // Cantidades dictadas por la dueña (2026-11-28): Inicial 20, 1.º 20,
  // 2.º 18 (9 niños y 9 niñas exactos) y 69 entre 3.º M/V, 4.º V y 5.º M.
  const GROUP_SEX = [[2, 2], [1, 2], [2, 2], [2, 1], [1, 2], [2, 1], [5, 5], [5, 5], [9, 9], [8, 9], [9, 8], [9, 9], [8, 9]];
  const GROUP_COUNTS = GROUP_SEX.map(([b, g]) => b + g);
  const GIRL_NAMES = ["María Fernanda", "Valentina", "Sofía", "Isabella", "Camila", "Lucía", "Martina", "Emma", "Mía", "Amelia", "Ashley", "Brianna", "Yamileth", "Esmeralda", "Perla", "Ámbar", "Noelia", "Dariana", "Yuleidy", "Franyelis", "Rosmery", "Anabel", "Génesis", "Kiara", "Luna", "Alondra", "Melany", "Scarlett", "Aitana", "Zoe"];
  const BOY_NAMES = ["Santiago", "Mateo", "Sebastián", "Alejandro", "Diego", "Gabriel", "Adrián", "Lucas", "Thiago", "Enmanuel", "Yadiel", "Jostin", "Brayan", "Wilmer", "Starlin", "Dauris", "Elian", "Josué", "Ángel", "Dylan", "Iker", "Liam", "Noah", "Ethan", "Gael", "Dante", "Bruno", "Alan", "Cristopher", "Yandel"];
  const SURNAMES = ["Rodríguez", "Pérez", "García", "Fernández", "González", "Martínez", "Sánchez", "Ramírez", "Torres", "Vásquez", "Castillo", "Reyes", "Jiménez", "Morales", "Herrera", "Medina", "Guerrero", "Ortiz", "Núñez", "Méndez", "Chávez", "Guillén", "Santos", "Beltré", "De la Cruz", "Rosario", "Encarnación", "Paulino", "Cabrera", "Mejía", "Aquino", "Batista", "Polanco", "Ventura", "Feliz", "Cuevas", "Matos", "Peralta", "Sosa", "Valdez", "Ramos", "Peña", "Brito", "Lora", "Marte", "Arias", "Suero"];
  // Asignaciones REALES dictadas por la dueña (2026-11-28): cada
  // asignatura, grado y tanda como valores individuales separados; los
  // grupos se listan uno a uno. Paola en 2.º es PROVISIONAL (sin nombrar).
  const INICIAL_SUBJECTS = ["Lengua Española", "Matemática", "Educación Artística", "Ciencias Sociales", "Ciencias Naturales"];
  const BASICAS_ARTISTICA = ["Lengua Española", "Matemática", "Ciencias Sociales", "Ciencias Naturales", "Educación Artística"];
  const ALL_GRADES = ["Pre-Kínder", "Kínder", "Pre-Primero", "1.º", "2.º", "3.º", "4.º", "5.º"];
  const ALL_GROUPS = ["Pre-Kínder|Matutina", "Pre-Kínder|Vespertina", "Kínder|Matutina", "Kínder|Vespertina", "Pre-Primero|Matutina", "Pre-Primero|Vespertina", "1.º|Matutina", "1.º|Vespertina", "2.º|Matutina", "3.º|Matutina", "3.º|Vespertina", "4.º|Vespertina", "5.º|Matutina"];
  const TEACHER_SEED = [
    { name: "Profe Dariana", kind: "aula", grades: ["Pre-Kínder", "Kínder"], tandas: ["Matutina", "Vespertina"], groups: ["Pre-Kínder|Matutina", "Pre-Kínder|Vespertina", "Kínder|Matutina", "Kínder|Vespertina"], subjects: INICIAL_SUBJECTS },
    { name: "Profe Jennifer", kind: "aula", grades: ["Pre-Kínder", "Kínder"], tandas: ["Matutina", "Vespertina"], groups: ["Pre-Kínder|Matutina", "Pre-Kínder|Vespertina", "Kínder|Matutina", "Kínder|Vespertina"], subjects: INICIAL_SUBJECTS },
    { name: "Profe Rosa Julia", kind: "aula", grades: ["Pre-Primero"], tandas: ["Matutina", "Vespertina"], groups: ["Pre-Primero|Matutina", "Pre-Primero|Vespertina"], subjects: INICIAL_SUBJECTS },
    { name: "Profe Laudis", kind: "aula", grades: ["1.º"], tandas: ["Matutina", "Vespertina"], groups: ["1.º|Matutina", "1.º|Vespertina"], subjects: BASICAS_ARTISTICA },
    { name: "Profe Paola", kind: "aula", grades: ["2.º"], tandas: ["Matutina"], groups: ["2.º|Matutina"], subjects: BASICAS_ARTISTICA },
    { name: "Profe Marideli", kind: "aula", grades: ["3.º"], tandas: ["Matutina", "Vespertina"], groups: ["3.º|Matutina", "3.º|Vespertina"], subjects: BASICAS_ARTISTICA },
    { name: "Profe Albania", kind: "aula", grades: ["4.º", "5.º"], tandas: ["Matutina", "Vespertina"], groups: ["4.º|Vespertina", "5.º|Matutina"], subjects: [...BASICAS_ARTISTICA, "Educación Sexual"] },
    { name: "Profe Sor Iris", kind: "especial", grades: ALL_GRADES, tandas: ["Matutina", "Vespertina"], groups: ALL_GROUPS, subjects: ["Formación Humana"] },
    { name: "Profe Yocaira", kind: "especial", grades: ALL_GRADES, tandas: ["Matutina", "Vespertina"], groups: ALL_GROUPS, subjects: ["Educación Física", "Inglés"] },
  ];
  function distribution(grade) {
    if (["Pre-Kínder", "Kínder", "Pre-Primero"].includes(grade)) {
      return [["Lengua Española", 5], ["Matemática", 5], ["Ciencias Sociales", 3], ["Ciencias Naturales", 3], ["Educación Artística", 3], ["Educación Física", 3], ["Formación Humana", 2], ["Inglés", 1]];
    }
    if (["1.º", "2.º", "3.º"].includes(grade)) {
      return [["Lengua Española", 6], ["Matemática", 6], ["Ciencias Sociales", 3], ["Ciencias Naturales", 3], ["Educación Artística", 2], ["Educación Física", 2], ["Formación Humana", 1], ["Inglés", 2]];
    }
    return [["Lengua Española", 5], ["Matemática", 5], ["Ciencias Sociales", 3], ["Ciencias Naturales", 3], ["Educación Artística", 2], ["Educación Física", 2], ["Formación Humana", 1], ["Inglés", 4]];
  }
  function slotsFor(tanda, level) {
    if (tanda === "Matutina") {
      return level === "Inicial" ? [[480, 525], [525, 570], [600, 645], [645, 690], [690, 720]] : [[480, 525], [525, 570], [570, 615], [640, 685], [685, 720]];
    }
    return level === "Inicial" ? [[840, 885], [885, 930], [960, 1005], [1005, 1050]] : [[840, 885], [885, 930], [930, 975], [1000, 1040]];
  }
  function teacherForGroup(grade, tanda) {
    const key = `${grade}|${tanda}`;
    for (const t of TEACHER_SEED) if (t.kind === "aula" && t.groups.includes(key)) return t.name;
    return "Profe Dariana";
  }
  // Titular ÚNICA de cada grado para los BLOQUES del horario (A10): en
  // Maestros, Dariana y Jennifer comparten Pre-Kínder y Kínder (dato real
  // dictado por la dueña, NO se toca), pero un bloque concreto solo puede
  // tener UNA maestra: el horario reparte los dos grados entre las dos
  // titulares asignadas; Maestros conserva a ambas en ambos.
  const BLOCK_TITULAR = { "Pre-Kínder": "Profe Dariana", "Kínder": "Profe Jennifer" };
  function blockTitular(grade, tanda) {
    return BLOCK_TITULAR[grade] ?? teacherForGroup(grade, tanda);
  }
  // Asignatura → especialista que la imparte (una a la vez, por separado).
  function specialistOf(subject) {
    if (subject === "Educación Física" || subject === "Inglés") return "Profe Yocaira";
    if (subject === "Formación Humana") return "Profe Sor Iris";
    return null;
  }
  // P22: la siembra corre SIEMPRE con SEEDING activo: nada de lo sembrado
  // (ni las reparaciones únicas sobre lo sembrado) entra en la cola de
  // subida a la nube. El ejemplo vive solo en este equipo.
  function ensureSeed() {
    if (SEEDING) return;
    SEEDING = true;
    try { ensureSeedImpl(); } finally { SEEDING = false; }
  }
  function ensureSeedImpl() {
    const settingsMap = getSettingsMap();
    const setIfAbsent = (k, v) => { if (!(k in settingsMap)) setSetting(k, v); };
    setIfAbsent("cuota", "3000");
    setIfAbsent("mora", "200");
    setIfAbsent("payment_methods", JSON.stringify(["Efectivo", "Transferencia Banreservas", "Transferencia Banco Popular"]));
    setIfAbsent("payment_concepts", JSON.stringify(["Mensualidad", "Mora", "Cafetería", "Uniformes"]));
    setIfAbsent("materials_list", JSON.stringify(["Cartulinas", "Folders", "Ega o silicón", "Sacapuntas", "Borradores", "Lápices", "Resmas de hojas de maquinilla", "Hojas de colores", "Cintas", "Pegantes", "Cinta doble cara"]));
    setIfAbsent("cobros_start", "2026-10");
    setIfAbsent("price_history", JSON.stringify([{ desde: "2026-10", cuota: 3000, mora: 200 }]));
    setIfAbsent("example_mode", "1");
    // Asignaciones REALES (2026-11-28): reemplazo único y persistente en
    // bases ya existentes (bandera teachers_real_v1: corre una sola vez).
    if (!("teachers_real_v1" in settingsMap)) {
      if (DB.tables.teachers.length > 0) {
        const userByName = new Map();
        for (const t of DB.tables.teachers) {
          if (t.userId != null) userByName.set(normPersonName(t.name), t.userId);
        }
        DB.tables.teachers = [];
        for (const t of TEACHER_SEED) {
          insertRow("teachers", {
            name: t.name, kind: t.kind, subjects: JSON.stringify(t.subjects), grades: JSON.stringify(t.grades),
            tandas: JSON.stringify(t.tandas), sections: JSON.stringify(["A"]), groupsList: JSON.stringify(t.groups),
            room: null, userId: userByName.get(normPersonName(t.name)) ?? null, isExample: 0,
          });
        }
        const activos = DB.tables.students.filter((s) => s.status === "activo").sort((a, b) => a.id - b.id);
        if (activos.length > 0) {
          const boys = activos.filter((s) => s.sex === "M");
          const girls = activos.filter((s) => s.sex === "F");
          let bi = 0, gi = 0;
          GROUPS.forEach((g, idx) => {
            const target = GROUP_COUNTS[idx] ?? 0;
            let takeB = 0, takeG = 0;
            if (g.grade === "2.º") {
              takeB = Math.min(9, boys.length - bi);
              takeG = Math.min(9, girls.length - gi);
              if (takeB + takeG < target) takeB = Math.min(target - takeG, boys.length - bi);
              if (takeB + takeG < target) takeG = Math.min(target - takeB, girls.length - gi);
            } else {
              const reserveB = idx < 8 ? 9 : 0;
              const reserveG = idx < 8 ? 9 : 0;
              const availB = Math.max(0, boys.length - bi - reserveB);
              const availG = Math.max(0, girls.length - gi - reserveG);
              takeB = availB + availG > 0 ? Math.round((target * availB) / (availB + availG)) : 0;
              takeB = Math.min(takeB, availB);
              takeG = target - takeB;
              if (takeG > availG) { takeG = availG; takeB = target - takeG; }
            }
            const chosen = [...boys.slice(bi, bi + takeB), ...girls.slice(gi, gi + takeG)];
            bi += takeB; gi += takeG;
            for (const s of chosen) {
              if (s.grade !== g.grade || s.tanda !== g.tanda || s.level !== g.level) {
                s.grade = g.grade; s.tanda = g.tanda; s.level = g.level;
                // P22: un estudiante de EJEMPLO conserva su marca vieja
                // (updatedAt=1): si la nube ya tiene su ficha, la de la
                // nube gana siempre y esta redistribución local no sube.
                if (s.isExample !== 1) { s.updatedAt = nowMs(); markDirty("students", s.id); }
              }
            }
          });
          const lastG = GROUPS[GROUPS.length - 1];
          for (const s of [...boys.slice(bi), ...girls.slice(gi)]) {
            if (s.grade !== lastG.grade || s.tanda !== lastG.tanda) {
              s.grade = lastG.grade; s.tanda = lastG.tanda; s.level = lastG.level;
              if (s.isExample !== 1) { s.updatedAt = nowMs(); markDirty("students", s.id); }
            }
          }
          DB.tables.teacherEnrollments = [];
          const counts = new Map();
          for (const s of DB.tables.students.filter((x) => x.status === "activo")) {
            const t = teacherForGroup(s.grade, s.tanda);
            const key = `${t}|${s.tanda}`;
            const cur = counts.get(key) ?? { boys: 0, girls: 0 };
            if (s.sex === "M") cur.boys += 1; else cur.girls += 1;
            counts.set(key, cur);
          }
          for (const [key, v] of counts) {
            const [teacherName, tanda] = key.split("|");
            insertRow("teacherEnrollments", { teacherName, tanda, boys: v.boys, girls: v.girls });
          }
        }
        scheduleSave();
      }
      setSetting("teachers_real_v1", "1");
    }
    // Reparación única de conflictos FALSOS de nacimiento (A10): la
    // semilla anterior dejaba a la misma titular en dos grados a la vez
    // (Dariana en Pre-Kínder Y en Kínder) y a las especialistas en dos
    // grupos a la misma hora. SOLO reacomoda los BLOQUES guardados del
    // horario: las fichas de Maestros no se tocan, y la detección de
    // conflictos tampoco. Corre una sola vez (bandera en settings).
    if (!("schedule_conflicts_repair_v1" in settingsMap)) {
      const all = DB.tables.scheduleEntries;
      const cur = new Map(all.map((e) => [e.id, { subject: e.subject, teacherName: e.teacherName }]));
      // 1) Titular única por grado en los bloques.
      for (const e of all) {
        if (specialistOf(e.subject)) continue;
        if (e.grade === "Kínder" && e.teacherName === "Profe Dariana") {
          cur.set(e.id, { subject: e.subject, teacherName: "Profe Jennifer" });
        } else if (e.grade === "Pre-Kínder" && e.teacherName === "Profe Jennifer") {
          cur.set(e.id, { subject: e.subject, teacherName: "Profe Dariana" });
        }
      }
      // 2) Especialistas: nunca en dos grupos a la vez; su asignatura se
      //    intercambia con una de aula del mismo grupo y día.
      const busy = new Map([["Profe Yocaira", new Set()], ["Profe Sor Iris", new Set()]]);
      const byGroupDay = new Map();
      for (const e of all) {
        const k = `${e.grade}|${e.section}|${e.tanda}|${e.weekday}`;
        byGroupDay.set(k, [...(byGroupDay.get(k) ?? []), e]);
      }
      for (const list of byGroupDay.values()) {
        const sorted = [...list].sort((a, b) => a.startMin - b.startMin);
        for (const e of sorted) {
          const subj = cur.get(e.id)?.subject ?? e.subject;
          const spec = specialistOf(subj);
          if (!spec) continue;
          const set = busy.get(spec);
          if (!set) continue;
          const key = `${e.weekday}-${e.startMin}`;
          if (!set.has(key)) { set.add(key); continue; }
          for (const other of sorted) {
            if (other.id === e.id) continue;
            const oSubj = cur.get(other.id)?.subject ?? other.subject;
            if (specialistOf(oSubj)) continue;
            const oKey = `${other.weekday}-${other.startMin}`;
            if (set.has(oKey)) continue;
            cur.set(e.id, { subject: oSubj, teacherName: blockTitular(e.grade, e.tanda) });
            cur.set(other.id, { subject: subj, teacherName: spec });
            set.add(oKey);
            break;
          }
        }
      }
      for (const e of all) {
        const c = cur.get(e.id);
        if (c && (c.subject !== e.subject || c.teacherName !== e.teacherName)) {
          updateRow("scheduleEntries", e.id, { subject: c.subject, teacherName: c.teacherName });
        }
      }
      setSetting("schedule_conflicts_repair_v1", "1");
    }
    // P22: si este equipo ya adoptó la nube una vez (cloud_synced_once),
    // la nube es su fuente: no se vuelve a sembrar ejemplo encima.
    const cloudAdopted = cloudConfigured() && settingsMap["cloud_synced_once"] === "1";
    if (DB.tables.teachers.length === 0 && !cloudAdopted) {
      for (const t of TEACHER_SEED) {
        insertRow("teachers", {
          name: t.name, kind: t.kind, subjects: JSON.stringify(t.subjects), grades: JSON.stringify(t.grades),
          tandas: JSON.stringify(t.tandas), sections: JSON.stringify(["A"]), groupsList: JSON.stringify(t.groups),
          room: null, userId: null, isExample: 0, updatedAt: 1,
        });
      }
    }
    if (DB.tables.students.length > 0) return;
    if (cloudAdopted) return;
    const rand = mulberry32(20261128);
    const pick = (arr) => arr[Math.floor(rand() * arr.length)];
    const newStudents = [];
    let nameIdx = 0;
    GROUPS.forEach((g, gi) => {
      const [nb, ng] = GROUP_SEX[gi] ?? [5, 5];
      const sexes = [...Array.from({ length: nb }, () => "M"), ...Array.from({ length: ng }, () => "F")];
      for (let i = sexes.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        const tmp = sexes[i]; sexes[i] = sexes[j]; sexes[j] = tmp;
      }
      for (let i = 0; i < sexes.length; i++) {
        const sex = sexes[i];
        const first = sex === "M" ? pick(BOY_NAMES) : pick(GIRL_NAMES);
        const s1 = SURNAMES[(nameIdx * 7 + gi * 3 + i) % SURNAMES.length];
        const s2 = SURNAMES[(nameIdx * 11 + 5) % SURNAMES.length];
        nameIdx += 1;
        const isNew = rand() < 0.3;
        newStudents.push({
          firstNames: first, lastNames: `${s1} ${s2}`, sex, level: g.level, grade: g.grade, section: "A", tanda: g.tanda,
          type: isNew ? "Nuevo" : "Reinscrito",
          entryDate: isNew
            ? `2026-0${8 + Math.floor(rand() * 2)}-${String(1 + Math.floor(rand() * 28)).padStart(2, "0")}`
            : `202${3 + Math.floor(rand() * 3)}-08-${String(1 + Math.floor(rand() * 28)).padStart(2, "0")}`,
          guardianPhone: null, missing: "[]", status: "activo", isExample: 1, createdAt: nowMs(), updatedAt: 1,
        });
      }
    });
    for (const s of newStudents) insertRow("students", s);
    const inserted = DB.tables.students.map((s) => ({ id: s.id, grade: s.grade, tanda: s.tanda, sex: s.sex }));
    inserted.forEach((s, idx) => {
      const r = mulberry32(5000 + idx);
      if (idx % 17 === 3) {
        insertRow("monthStatus", { studentId: s.id, year: 2026, month: 10, status: "Pagado", payDate: "2026-11-20", moraFrom: "2026-11-11", moraTo: null, updatedAt: 1 });
        insertRow("payments", { studentId: s.id, year: 2026, month: 10, payDate: "2026-11-20", concepts: JSON.stringify(["Mensualidad"]), uniformSub: null, method: "Efectivo", receiptLast4: null, receiptHolder: null, amountMonthly: 3000, amountMora: 0, amountExtra: 0, note: null, createdAt: nowMs(), updatedAt: 1 });
      } else if (idx % 23 === 5) {
        insertRow("monthStatus", { studentId: s.id, year: 2026, month: 10, status: "En mora", payDate: null, moraFrom: "2026-11-11", moraTo: null, updatedAt: 1 });
      } else {
        const day = 25 + Math.floor(r() * 6);
        insertRow("monthStatus", { studentId: s.id, year: 2026, month: 10, status: "Pagado", payDate: `2026-10-${day}`, moraFrom: null, moraTo: null, updatedAt: 1 });
        insertRow("payments", { studentId: s.id, year: 2026, month: 10, payDate: `2026-10-${day}`, concepts: JSON.stringify(["Mensualidad"]), uniformSub: null, method: idx % 3 === 0 ? "Transferencia Banreservas" : "Efectivo", receiptLast4: idx % 3 === 0 ? "4821" : null, receiptHolder: idx % 3 === 0 ? "Titular de ejemplo" : null, amountMonthly: 3000, amountMora: 0, amountExtra: 0, note: null, createdAt: nowMs(), updatedAt: 1 });
      }
      if (idx % 17 === 3 || idx % 23 === 5) {
        insertRow("monthStatus", { studentId: s.id, year: 2026, month: 11, status: "No pagado", payDate: null, moraFrom: null, moraTo: null, updatedAt: 1 });
      } else if (idx % 4 !== 0) {
        const day = 25 + Math.floor(r() * 5);
        insertRow("monthStatus", { studentId: s.id, year: 2026, month: 11, status: "Pagado", payDate: `2026-11-${day}`, moraFrom: null, moraTo: null, updatedAt: 1 });
        insertRow("payments", { studentId: s.id, year: 2026, month: 11, payDate: `2026-11-${day}`, concepts: JSON.stringify(["Mensualidad"]), uniformSub: null, method: "Efectivo", receiptLast4: null, receiptHolder: null, amountMonthly: 3000, amountMora: 0, amountExtra: 0, note: null, createdAt: nowMs(), updatedAt: 1 });
      } else {
        insertRow("monthStatus", { studentId: s.id, year: 2026, month: 11, status: "No pagado", payDate: null, moraFrom: null, moraTo: null, updatedAt: 1 });
      }
    });
    const days = ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27"];
    inserted.forEach((s, idx) => {
      const r = mulberry32(9000 + idx);
      const chronic = idx % 31 === 7;
      for (const d of days) {
        const roll = r();
        const status = chronic && roll < 0.55 ? "Ausente" : roll < 0.06 ? "Ausente" : roll < 0.13 ? "Tarde" : "Presente";
        insertRow("attendance", { studentId: s.id, date: d, status, updatedAt: 1 });
      }
    });
    const titles = [["Excelencia académica", "Mejor promedio del trimestre"], ["Mejor lector", "Leyó 10 libros en el trimestre"], ["Estrella de matemática", "Primer lugar en la olimpiada interna"], ["Buen compañero", "Ayudó a sus compañeros toda la semana"]];
    inserted.slice(0, 24).forEach((s, i) => {
      const t = titles[i % titles.length];
      insertRow("achievements", { studentId: s.id, title: t[0], description: t[1], date: `2026-11-${String(10 + (i % 15)).padStart(2, "0")}`, createdBy: teacherForGroup(s.grade, s.tanda), createdAt: nowMs(), updatedAt: 1 });
    });
    // Maestras transversales (una asignatura a la vez, por separado):
    // Yocaira da Educación Física e Inglés en todos los grados; Sor Iris
    // da Formación Humana en todos los grados. Cada una lleva su propio
    // registro de ocupación: si a una hora ya está con otro grupo, la
    // asignatura de este grupo se INTERCAMBIA con una de aula más adelante
    // en la misma semana del grupo (la distribución semanal no cambia y
    // la especialista nunca queda en dos grupos a la vez) — A10: los
    // datos de ejemplo nacen SIN conflictos falsos.
    const specBusy = new Map([["Profe Yocaira", new Set()], ["Profe Sor Iris", new Set()]]);
    for (const g of GROUPS) {
      const aula = blockTitular(g.grade, g.tanda);
      const slots = slotsFor(g.tanda, g.level);
      const bySubj = new Map();
      for (const [subj, n] of distribution(g.grade)) bySubj.set(subj, n);
      const spread = [];
      while (spread.length < 25) {
        for (const [subj] of distribution(g.grade)) {
          const left = bySubj.get(subj) ?? 0;
          if (left > 0 && spread.length < 25) { spread.push(subj); bySubj.set(subj, left - 1); }
        }
      }
      const perDay = slots.length;
      const totalPos = perDay * 5;
      const seq = Array.from({ length: totalPos }, (_, i) => spread[i] ?? "Lengua Española");
      const posKey = (pos) => {
        const day = Math.floor(pos / perDay) + 1;
        const slot = slots[pos % perDay] ?? [0, 0];
        return { day, start: slot[0], end: slot[1], key: `${day}-${slot[0]}` };
      };
      for (let pos = 0; pos < totalPos; pos++) {
        let subj = seq[pos];
        let spec = specialistOf(subj);
        if (spec && specBusy.get(spec)?.has(posKey(pos).key)) {
          // Intercambio dentro de la semana del grupo: esta asignatura
          // pasa a un hueco posterior con una asignatura de aula.
          for (let j = pos + 1; j < totalPos; j++) {
            const other = seq[j];
            if (specialistOf(other)) continue;
            if (specBusy.get(spec)?.has(posKey(j).key)) continue;
            seq[j] = subj;
            seq[pos] = other;
            subj = other;
            spec = null;
            break;
          }
        }
        let teacher = aula;
        if (spec) {
          const busySet = specBusy.get(spec);
          if (busySet && !busySet.has(posKey(pos).key)) { teacher = spec; busySet.add(posKey(pos).key); }
        }
        const { day, start, end } = posKey(pos);
        insertRow("scheduleEntries", { grade: g.grade, section: "A", tanda: g.tanda, weekday: day, startMin: start, endMin: end, subject: subj, teacherName: teacher, room: null, updatedAt: 1 });
      }
    }
    for (const ev of [
      { title: "Exámenes trimestrales — Primaria", date: "2026-12-07", time: "08:00", category: "Exámenes" },
      { title: "Exámenes trimestrales — Inicial", date: "2026-12-09", time: "08:00", category: "Exámenes" },
      { title: "Fiesta de Navidad", date: "2026-12-18", time: "09:00", category: "Evento" },
      { title: "Inicio de vacaciones de Navidad", date: "2026-12-21", time: "08:00", category: "Vacaciones/Feriado" },
      { title: "Cierre del primer trimestre", date: "2026-12-11", time: "12:00", category: "Trimestre" },
    ]) insertRow("calendarEvents", { ...ev, updatedAt: 1 });
    const now = nowMs();
    for (const p of [
      { childName: "Niño/a de ejemplo 1", parentName: "Madre de ejemplo", phone: "809-555-0101", gradeInterest: "Kínder", stage: "Nuevo", status: "activo", reason: null, prevStage: null, notes: null, createdAt: now },
      { childName: "Niño/a de ejemplo 2", parentName: "Padre de ejemplo", phone: "809-555-0102", gradeInterest: "1.º", stage: "Contactado", status: "activo", reason: null, prevStage: null, notes: null, createdAt: now },
      { childName: "Niño/a de ejemplo 3", parentName: "Madre de ejemplo", phone: "809-555-0103", gradeInterest: "Pre-Primero", stage: "Seguimiento", status: "activo", reason: null, prevStage: null, notes: null, createdAt: now },
      { childName: "Niño/a de ejemplo 4", parentName: "Padre de ejemplo", phone: "809-555-0104", gradeInterest: "3.º", stage: "Entrevista", status: "activo", reason: null, prevStage: null, notes: null, createdAt: now },
      { childName: "Niño/a de ejemplo 5", parentName: "Madre de ejemplo", phone: "809-555-0105", gradeInterest: "2.º", stage: "Inscrito", status: "activo", reason: null, prevStage: null, notes: null, createdAt: now },
      { childName: "Niño/a de ejemplo 6", parentName: "Padre de ejemplo", phone: "809-555-0106", gradeInterest: "Pre-Kínder", stage: "Seguimiento", status: "no_continua", reason: "Cancelado", prevStage: "Seguimiento", notes: null, createdAt: now },
      { childName: "Niño/a de ejemplo 7", parentName: "Madre de ejemplo", phone: "809-555-0107", gradeInterest: "4.º", stage: "Contactado", status: "no_continua", reason: "Abandonado", prevStage: "Contactado", notes: null, createdAt: now },
    ]) insertRow("crmProspects", { ...p, updatedAt: 1 });
    inserted.forEach((s, idx) => {
      if (idx % 2 === 0) insertRow("studentMaterials", { studentId: s.id, situation: "trajo", items: JSON.stringify(["Cartulinas", "Folders", "Lápices", "Borradores"]), date: "2026-09-05", amount: null, updatedAt: 1 });
      else if (idx % 7 === 0) insertRow("studentMaterials", { studentId: s.id, situation: "pago", items: JSON.stringify([]), date: "2026-09-06", amount: 1500, updatedAt: 1 });
    });
    const counts = new Map();
    for (const s of inserted) {
      const t = teacherForGroup(s.grade, s.tanda);
      const key = `${t}|${s.tanda}`;
      const cur = counts.get(key) ?? { boys: 0, girls: 0 };
      if (s.sex === "M") cur.boys += 1; else cur.girls += 1;
      counts.set(key, cur);
    }
    for (const [key, v] of counts) {
      const [teacherName, tanda] = key.split("|");
      if (!DB.tables.teacherEnrollments.some((e) => e.teacherName === teacherName && e.tanda === tanda)) {
        insertRow("teacherEnrollments", { teacherName, tanda, boys: v.boys, girls: v.girls, updatedAt: 1 });
      }
    }
    scheduleSave();
  }

  // ------------------------------------------------------------------ dominio (igual que el servidor)
  function teacherGroups(t) {
    const groups = parseArr(t.groupsList);
    if (groups.length > 0) return new Set(groups);
    const set = new Set();
    for (const g of parseArr(t.grades)) for (const td of parseArr(t.tandas)) set.add(`${g}|${td}`);
    return set;
  }
  // Orden oficial de grados (P10) para MOSTRAR la ficha de una maestra
  // (mge-v24, espejo del servidor): grados y grupos salen siempre
  // Pre-Kínder, Kínder, Pre-Primero, 1.º…5.º (Matutina antes que
  // Vespertina), nunca en el orden en que quedaron guardados.
  const GRADE_ORDER_OFFICIAL = ["Pre-Kínder", "Kínder", "Pre-Primero", "1.º", "2.º", "3.º", "4.º", "5.º"];
  function gradeRankOfficial(grade) {
    const i = GRADE_ORDER_OFFICIAL.indexOf(grade);
    return i < 0 ? GRADE_ORDER_OFFICIAL.length : i;
  }
  function sortGradesOfficial(grades) {
    return [...grades].sort((a, b) => gradeRankOfficial(a) - gradeRankOfficial(b) || a.localeCompare(b, "es"));
  }
  function sortGroupsOfficial(groups) {
    return [...groups].sort((a, b) => {
      const [ga, ta] = a.split("|");
      const [gb, tb] = b.split("|");
      return gradeRankOfficial(ga ?? "") - gradeRankOfficial(gb ?? "")
        || (ta === tb ? 0 : ta === "Matutina" ? -1 : 1)
        || (ga ?? "").localeCompare(gb ?? "", "es");
    });
  }
  function teacherRecordForUser(userId) {
    return DB.tables.teachers.find((t) => t.userId === userId) ?? null;
  }
  function deriveTeacher(teachers, grade, tanda, section) {
    const key = `${grade}|${tanda}`;
    for (const t of teachers) {
      if (t.kind !== "aula") continue;
      const sections = parseArr(t.sections);
      if (sections.length > 0 && !sections.includes(section)) continue;
      if (teacherGroups(t).has(key)) return t.name;
    }
    return null;
  }
  function deriveEntryTeacher(teachers, e) {
    const key = `${e.grade}|${e.tanda}`;
    const sectionOk = (t) => { const secs = parseArr(t.sections); return secs.length === 0 || secs.includes(e.section); };
    const teaches = (t) => parseArr(t.subjects).includes(e.subject);
    // Si el nombre GUARDADO en el bloque es una de las maestras que cubren
    // ese grupo y esa asignatura, manda él: cuando dos titulares comparten
    // un grado (Dariana y Jennifer en Pre-Kínder y Kínder), el bloque dice
    // cuál de las dos lo da y la derivación no la pone en dos grupos a la
    // vez (A10: sin conflictos falsos, sin tocar las fichas de Maestros).
    const stored = teachers.find((t) => t.name === e.teacherName);
    const aulaCands = teachers.filter((t) => t.kind === "aula" && sectionOk(t) && teaches(t) && teacherGroups(t).has(key));
    if (stored && aulaCands.some((t) => t.id === stored.id)) return stored.name;
    if (aulaCands[0]) return aulaCands[0].name;
    const anyCands = teachers.filter((t) => sectionOk(t) && teaches(t) && parseArr(t.grades).includes(e.grade) && parseArr(t.tandas).includes(e.tanda));
    if (stored && anyCands.some((t) => t.id === stored.id)) return stored.name;
    if (anyCands[0]) return anyCands[0].name;
    return deriveTeacher(teachers, e.grade, e.tanda, e.section) ?? e.teacherName;
  }
  function studentIdsForTeacher(t) {
    // mge-v24 — FUENTE ÚNICA DE CONTEO Y ALCANCE (espejo del servidor):
    // la derivación por ficha (studentsOfTeacher). Antes esta función
    // contaba por GRUPOS de la ficha y, para la especial, sumaba los
    // grupos que salían de los bloques del horario: con dos fichas
    // cubriendo el mismo grupo (las gemelas «Profe X» / nombre
    // completo), AMBAS recibían a todos los estudiantes del grupo —
    // Roles y el espejo decían 11 donde Maestros decía 5. Desde v24 el
    // alcance y el conteo salen de la MISMA derivación: la de aula, los
    // estudiantes cuya maestra derivada es ella; la especial, el cruce
    // grados×tandas×secciones de SU ficha (A12: las asignaciones viven
    // en Maestros, no en el horario).
    const teachers = DB.tables.teachers;
    const withNames = DB.tables.students.map((s) => ({
      ...s,
      teacherName: deriveTeacher(teachers, s.grade, s.tanda, s.section),
    }));
    return studentsOfTeacher(
      { name: t.name, kind: t.kind, grades: parseArr(t.grades), tandas: parseArr(t.tandas), sections: parseArr(t.sections) },
      withNames,
    ).map((s) => s.id);
  }
  function ownStudentIds(userId) {
    const t = teacherRecordForUser(userId);
    if (!t) return [];
    return studentIdsForTeacher(t);
  }
  function assertWithinJornada(tanda, startMin, endMin) {
    const fuera = startMin < JORNADA_START || endMin > JORNADA_END
      || (tanda === "Matutina" && endMin > 720)
      || (tanda === "Vespertina" && startMin < 840);
    if (fuera) throw new Error("Ese bloque queda fuera de la jornada (7:45 a. m. – 5:30 p. m.). La jornada termina a las 5:30 p. m.");
  }
  function missingFromValues(entryDate) { return entryDate ? [] : ["entryDate"]; }
  function writeHistory(rows) {
    for (const r of rows) {
      const date = r.date ?? todayISO();
      insertRow("historyLog", {
        studentName: r.studentName, action: r.action, fromGroup: r.fromGroup ?? null, toGroup: r.toGroup ?? null,
        date, schoolYear: schoolYearForISO(date), roleName: r.roleName, createdAt: nowMs(),
      });
    }
  }
  function activeRoleCounts() {
    const counts = { Administradora: 0, Directora: 0, Coordinadora: 0, Maestra: 0 };
    for (const u of DB.tables.users) {
      if (u.status !== "activa") continue;
      for (const r of parseArr(u.roles)) if (r in counts) counts[r] += 1;
    }
    return counts;
  }
  function roleFull(counts, role) {
    const max = ROLE_LIMITS[role];
    return max != null && counts[role] >= max;
  }
  function roleFullMessage(role) {
    const max = ROLE_LIMITS[role];
    return max === 1
      ? `Ya hay una cuenta activa de ${role}: ese rol admite máximo ${max}.`
      : `El cupo de ${role} está lleno: máximo ${max} cuentas activas.`;
  }
  function parseTeacherPick(raw) {
    if (!raw) return { grades: [], subjects: [], tandas: [], sections: ["A"] };
    try {
      const v = typeof raw === "string" ? JSON.parse(raw) : raw;
      const arr = (x) => (Array.isArray(x) ? x.filter((s) => typeof s === "string") : []);
      return { grades: arr(v.grades), subjects: arr(v.subjects), tandas: arr(v.tandas), sections: arr(v.sections).length ? arr(v.sections) : ["A"] };
    } catch { return { grades: [], subjects: [], tandas: [], sections: ["A"] }; }
  }
  function gruposForProfile(teacherRec) {
    // «grado|sección|tanda» de la ficha de maestra: lo que miran las reglas
    // de Firestore para acotar lo que una maestra puede tocar en la nube.
    if (!teacherRec) return [];
    const out = [];
    const sections = parseArr(teacherRec.sections);
    const secs = sections.length ? sections : ["A"];
    for (const g of teacherGroups(teacherRec)) {
      const [grade, tanda] = g.split("|");
      for (const s of secs) out.push(`${grade}|${s}|${tanda}`);
    }
    return out;
  }
  function attachTeacherRecord(user, tp) {
    const groups = [];
    for (const g of tp.grades) for (const td of tp.tandas) groups.push(`${g}|${td}`);
    const match = DB.tables.teachers.find((t) => t.userId == null && normPersonName(t.name) === normPersonName(user.name));
    if (match) {
      updateRow("teachers", match.id, { userId: user.id });
      return match.id;
    }
    const row = insertRow("teachers", {
      name: user.name.startsWith("Profe") ? user.name : `Profe ${user.name}`,
      kind: "aula", subjects: JSON.stringify(tp.subjects), grades: JSON.stringify(tp.grades),
      tandas: JSON.stringify(tp.tandas), sections: JSON.stringify(tp.sections.length ? tp.sections : ["A"]),
      groupsList: JSON.stringify(groups), room: null, userId: user.id, isExample: 0,
    });
    return row.id;
  }
  function linkStaffMemberByName(userId, name) {
    const match = DB.tables.staffMembers.find((m) => m.userId == null && normPersonName(m.name) === normPersonName(name));
    if (match) updateRow("staffMembers", match.id, { userId });
  }

  // Sesiones locales (30 días, renovables con el uso — igual que el servidor).
  // En modo nube la sesión local se apoya en la sesión de Firebase Auth del
  // equipo; cada equipo tiene las suyas y no interfieren entre sí.
  const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
  const SESSION_RENEW_AFTER_MS = 24 * 3600 * 1000;
  function requireSession(token) {
    const sess = DB.tables.sessions.find((s) => s.token === token);
    if (!sess) throw new Error("Sesión no válida. Vuelve a entrar.");
    const now = nowMs();
    if (now - sess.createdAt > SESSION_TTL_MS) {
      deleteRow("sessions", sess.id);
      throw new Error("Tu sesión venció. Vuelve a entrar.");
    }
    if (now - sess.createdAt > SESSION_RENEW_AFTER_MS) {
      sess.createdAt = now; scheduleSave();
    }
    const user = findRow("users", sess.userId);
    if (!user) throw new Error("Sesión no válida. Vuelve a entrar.");
    return { user, role: sess.activeRole, token, sess };
  }
  function requireRole(info, allowed) {
    if (!allowed.includes(info.role)) throw new Error("Tu rol no tiene permiso para esta acción.");
  }
  function makeSession(user, role, opts = {}) {
    const token = newToken();
    insertRow("sessions", { token, userId: user.id, activeRole: role, createdAt: nowMs(),
      ...(opts.changePasswordLocalOnly ? { changeLocalOnly: 1 } : {}),
      ...(opts.changePasswordRecoveryPending ? { recoveryPending: 1 } : {}) });
    return {
      token, needsRoleChoice: false, roles: parseArr(user.roles),
      user: {
        id: user.id, name: user.name, username: user.username, roles: parseArr(user.roles),
        activeRole: role, mustChangePassword: user.mustChangePassword === 1,
        // mge-v33 (trampa C): el cambio obligatorio que sigue a un
        // canje LOCAL en un equipo divergido es SOLO de este equipo:
        // la pantalla lo dice antes de que ella escriba nada.
        changePasswordLocalOnly: opts.changePasswordLocalOnly === true,
        // mge-v35: canje de código validado pero AÚN no quemado: solo
        // se consume si la reconexión cruza; la pantalla lo dice antes.
        changePasswordRecoveryPending: opts.changePasswordRecoveryPending === true,
      },
    };
  }
  function recordFailedLogin(username, accountExists) {
    const key = normUsername(username);
    const now = nowMs();
    const row = DB.tables.failedLogins.find((f) => f.username === key);
    if (row) { row.attempts += 1; row.lastAt = now; row.accountExists = accountExists ? 1 : 0; row.updatedAt = now; scheduleSave(); }
    else {
      const r = { username: key, accountExists: accountExists ? 1 : 0, attempts: 1, lastAt: now, updatedAt: now };
      DB.tables.failedLogins.push(r); scheduleSave();
    }
    if (cloud.mode === "cloud") void cloud.recordAlert(key, accountExists);
  }
  function clearFailedLogin(username) {
    const key = normUsername(username);
    // mge-v32: la alerta de un usuario puede vivir bajo VARIAS claves
    // a la vez — la normalizada y las LEGADAS con «@», mayúsculas o
    // espacios que escribieron las versiones anteriores (la de la
    // dueña: «@dirauditoria», creada en la era en que la alerta se
    // direccionaba sin normalizar). Borrar solo la fila exacta dejaba
    // las variantes vivas: la ✕ «no funcionaba» y la bajada resucitaba
    // la alerta. Ahora se retiran TODAS las variantes — la fila local,
    // la foto de la nube en este equipo (cloudAlerts) — y queda una
    // TUMBA local con la hora del descarte: si el documento legado de
    // la nube tarda en borrarse, la bajada no lo resucita en el panel
    // (pullAlerts lo suprime y lo retira al pasar); un intento NUEVO,
    // con fecha posterior a la tumba, sí vuelve a alertar.
    const variantIds = new Set([key, `@${key}`]);
    for (const k of Object.keys(DB.cloudAlerts ?? {})) if (normUsername(k) === key) variantIds.add(k);
    const rawArg = String(username ?? "").trim();
    if (rawArg) variantIds.add(rawArg);
    DB.tables.failedLogins = DB.tables.failedLogins.filter((f) => normUsername(f.username) !== key);
    for (const k of Object.keys(DB.cloudAlerts ?? {})) {
      if (normUsername(k) === key) delete DB.cloudAlerts[k];
    }
    if (!DB.alertTombstones || typeof DB.alertTombstones !== "object") DB.alertTombstones = {};
    DB.alertTombstones[key] = nowMs();
    scheduleSave();
    if (cloud.mode === "cloud") void cloud.clearAlert(key, [...variantIds]);
  }

  // ----- P2: códigos de recuperación de la Administradora (sin internet).
  // Juego de 6 códigos de UN SOLO uso, guardados SOLO como huella SHA-256
  // con sal (igual que las contraseñas) — nunca en texto plano y nunca en
  // el respaldo .json. Generar un juego nuevo anula el anterior completo.
  // En modo nube el juego viaja SOLO como huellas en el documento
  // «credenciales/{usuario}» (campo recovery), para canjearlo en
  // cualquier equipo; la colección de datos jamás lo contiene.
  const RECOVERY_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  // mge-v35: el código canjeado vive SOLO en memoria mientras la
  // sesión de recuperación intenta cruzar el puente (jamás se guarda
  // en la foto local): sirve para marcar su huella en el espejo de
  // «credenciales» cuando el puente por fin cruza.
  const recoveryPlainByToken = new Map();
  function newRecoveryCodePlain() {
    // mge-v36 (P6): juego NUEVO de 12 caracteres (~59 bits, antes 8
    // ≈ 39,6) en tres grupos legibles. Solo afecta a juegos
    // generados desde ahora: el papel vigente se canjea igual
    // (normalizeRecoveryCode quita guiones y espacios).
    const rnd = new Uint32Array(12);
    crypto.getRandomValues(rnd);
    let s = "";
    for (let i = 0; i < 12; i++) s += RECOVERY_ALPHABET[rnd[i] % RECOVERY_ALPHABET.length];
    return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
  }
  const normalizeRecoveryCode = (code) => String(code ?? "").toUpperCase().replace(/[\s-]+/g, "");
  async function generateRecoverySetLocal(userId, username = null) {
    DB.tables.recoveryCodes = DB.tables.recoveryCodes.filter((c) => c.userId !== userId);
    // mge-v36: cada juego lleva su sello (setId): el contador cuenta
    // SOLO el juego vigente confirmado y la limpieza retira los
    // juegos sombra acumulados sin tocar el vigente (evidencia real
    // 2026-12-10: «te quedan 25» sumando generaciones).
    const setId = (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `set-${nowMs()}-${Math.random()}`);
    DB.recoverySetId = setId;
    const plains = [];
    for (let i = 0; i < 6; i++) {
      const plain = newRecoveryCodePlain();
      const salt = newSalt();
      const hash = await hashPassword(normalizeRecoveryCode(plain), salt);
      // mge-v34: la DIRECCIÓN del canje de nube de cada código (su
      // huella, jamás el texto plano) queda guardada en este equipo.
      // Si el juego nace sin sesión activa (solo local) y luego se
      // canjea uno aquí mismo, tras cruzar el puente los códigos
      // restantes se confirman en la nube por su dirección, aunque el
      // texto plano ya no exista en ninguna parte.
      const canjeId = username ? await canjeIdFor("rec", username, normalizeRecoveryCode(plain)) : null;
      insertRow("recoveryCodes", { userId, salt, hash, usedAt: null, createdAt: nowMs(),
        ...(canjeId ? { canjeId } : {}), ...(setId ? { setId } : {}) });
      plains.push(plain);
    }
    scheduleSave();
    return plains;
  }
  function recoverySetForDoc(userId) {
    return DB.tables.recoveryCodes
      .filter((c) => c.userId === userId)
      .map((c) => ({ salt: c.salt, hash: c.hash, usedAt: c.usedAt ?? null,
        ...(c.canjeId ? { canjeId: c.canjeId } : {}) }));
  }
  async function pushRecoveryToDoc(username, userId, onlyIfDiffers = false) {
    if (cloud.mode !== "cloud" || !cloud.fs) return false;
    try {
      const mine = recoverySetForDoc(userId);
      if (onlyIfDiffers) {
        // Auto-sanación sin ruido y sin disputas: si la nube YA guarda
        // un juego, ese manda y no se escribe nada (un ingreso correcto
        // no genera escrituras en círculo, y el juego de un equipo no
        // pisa el que la administradora generó en otro). Solo se
        // escribe cuando a la nube le FALTA el juego: ese era el
        // empuje fallido que esta sanación repara.
        const snap = await withWriteTimeout(cloud.fs.collection("credenciales").doc(username).get(), 15000);
        const theirs = snap?.exists && Array.isArray(snap.data().recovery) ? snap.data().recovery : null;
        if (theirs !== null && theirs.length > 0) return true;
      }
      const setId = DB.tables.recoveryCodes.find((c) => c.userId === userId && c.setId)?.setId ?? null;
      await withWriteTimeout(cloud.fs.collection("credenciales").doc(username).set(
        { recovery: mine, ...(setId ? { recoverySetId: setId } : {}), updatedAt: nowMs() }, { merge: true },
      ), 15000);
      return true;
    } catch { /* sin red o sin permiso: el juego local sigue valiendo en este equipo */ return false; }
  }
  // ── v30 (MANDATO 3): el hueco de Auth, siempre limpio ─────────────
  // Ninguna sesión ANÓNIMA puede quedar ESTACIONADA ocupando el hueco
  // de Firebase Auth al terminar un intento de entrada, un canje o una
  // sincronización: el hueco queda con la sesión REAL o VACÍO. La
  // anónima temporal sigue siendo la herramienta legítima para LEER
  // canjes y ESCRIBIR alertas antes de entrar (las reglas solo exigen
  // «firmado»), pero nace y muere dentro de la operación que la usa.
  async function evictParkedAnonymous() {
    try {
      if (!cloud.sessionActiva && cloud.auth?.currentUser?.isAnonymous) {
        await cloud.auth.signOut();
        return true;
      }
    } catch { /* noop */ }
    return false;
  }
  // Ejecuta `fn` con ALGUNA firma en el hueco: si está vacío firma
  // anónimo y lo CIERRA al terminar (si no hay sesión real activa);
  // si ya hay una sesión (real o anónima), la usa sin tocarla.
  async function withSignedSlot(fn) {
    let createdAnon = false;
    try {
      if (cloud.auth && !cloud.auth.currentUser) {
        try { await cloud.auth.signInAnonymously(); createdAnon = !!cloud.auth.currentUser?.isAnonymous; } catch { /* noop */ }
      }
      return await fn();
    } finally {
      if (createdAnon) await evictParkedAnonymous();
    }
  }

  // ── CANJES (R-1, rediseño de la plomería sin lectura abierta) ───────
  // La entrada con provisional y el canje de códigos ya NO leen el
  // documento «credenciales» de nadie (su lectura quedó cerrada a la
  // administradora y a la propia cuenta): cada secreto de un solo uso
  // vive en un documento de la colección «canjes» DIRECCIONADO POR LA
  // HUELLA DEL PROPIO SECRETO — sha256(tipo|usuario|secreto). Conocer
  // la dirección exige conocer el secreto; la colección no se puede
  // listar sin ser administradora, así que no hay nada que atacar fuera
  // de línea. El documento solo dice a qué cuenta pertenece el canje y
  // si ya se usó; usarlo lo quema (usedAt) en el acto.
  const canjeIdFor = (kind, username, secret) => sha256Hex(`${kind}|${username}|${secret}`);
  async function createCanjeById(id, fields) {
    const ref = cloud.fs.collection("canjes").doc(id);
    // mge-v34: un canje «app» OBSOLETO en la misma dirección (atado a
    // una identidad anterior, p. ej. la misma contraseña puesta tras
    // una re-fundación) envenenaba la rotación: el set() caía como
    // update y las reglas solo dejan tocar usedAt -> permission-denied
    // y el puente moría. Si ya existe idéntico se reutiliza; si es
    // «app» y apunta a otra identidad/correo, se borra (las reglas lo
    // dejan a cualquier firmado) y se crea fresco.
    try {
      const prev = await withWriteTimeout(ref.get(), 15000);
      if (prev.exists) {
        const c = prev.data();
        const same = c.username === fields.username && c.kind === fields.kind
          && (c.uid ?? null) === (fields.uid ?? null) && !c.usedAt
          && (fields.authEmail ? c.authEmail === fields.authEmail : true)
          // mge-v36: un canje legado sin procedencia se re-sella
          // (borrar + crear) para que pueda probar el puente.
          && (!fields.createdByUid || c.createdByUid === fields.createdByUid);
        if (same) return id;
        if (fields.kind === "app" || fields.kind === "rec") {
          try { await withWriteTimeout(ref.delete(), 15000); } catch { /* el set dirá la causa */ }
        }
      }
    } catch (e) {
      if (errCode(e) === "local-timeout" || errCode(e) === "unavailable") throw e;
      /* sin lectura: se intenta crear y el error real manda */
    }
    await withWriteTimeout(ref.set(fields), 15000);
    return id;
  }
  async function createCanje(kind, username, user, secret, authEmail = null, extra = {}) {
    const id = await canjeIdFor(kind, username, secret);
    return createCanjeById(id, {
      username, uid: user.uid ?? null, name: user.name ?? username,
      roles: parseArr(user.roles), kind, usedAt: null,
      // mge-v36 (P2): procedencia — quién creó este canje. Las
      // reglas v36 solo aceptan como prueba del puente un «app»
      // creado por la propia identidad vieja, y «rec»/«prov»
      // creados por la administradora.
      createdByUid: cloud.auth?.currentUser?.uid ?? null,
      // mge-v33: el correo Auth VIGENTE de la cuenta (la gemela «.f»
      // tras una re-fundación, cuyo correo se deriva de la clave de
      // ENTONCES): si la clave rota en sesión activa, otro equipo que
      // entre con la nueva por este canje sabe contra qué identidad
      // firmar — el correo derivado de la clave nueva no existe.
      ...(authEmail ? { authEmail } : {}),
      ...extra,
      createdAt: nowMs(), updatedAt: nowMs(),
    });
  }
  // mge-v33: ¿el marcador de fundación vive en OTRA identidad que la
  // de la fila local? Es la firma del equipo DIVERGIDO tras una
  // re-fundación hecha en otro equipo (PC del colegio, 2026-12-10):
  // su uid local quedó obsoleto y cualquier «arreglo» desde aquí
  // (generar códigos, canjear el juego local, re-fundar) solo toca
  // este equipo o deja gemelas huérfanas. Devuelve el uid del
  // marcador, null si no hay marcador, o undefined si no se pudo leer.
  async function founderMarkerUid() {
    if (cloud.mode !== "cloud" || !cloud.fs || !cloud.auth) return undefined;
    try {
      return await withSignedSlot(async () => {
        if (!cloud.auth.currentUser) return undefined;
        const f = await cloud.fs.collection("ajustes").doc("fundacion").get();
        return f.exists ? (f.data().uid ?? null) : null;
      });
    } catch { return undefined; }
  }
  async function founderElsewhere(user) {
    const marker = await founderMarkerUid();
    return marker !== undefined && marker !== null && marker !== (user?.uid ?? null);
  }
  // mge-v36 (P7): si la nube ya exige una versión mínima mayor que
  // la de este equipo (ajustes/fundacion.minAppVersion, lo sella la
  // administradora al entrar con la versión nueva), el procedimiento
  // de recuperación se DETIENE antes de gastar código o tocar nada:
  // hay que actualizar/recargar la app primero. Solo aplica a
  // recuperar/generar códigos/restablecer/re-fundar, jamás al uso
  // diario ni a la asistencia sin conexión. Si no se puede leer la
  // nube, no se bloquea (la causa real la dirá el propio flujo).
  async function assertAppVersionForRecovery() {
    if (cloud.mode !== "cloud" || !cloud.fs || !cloud.auth) return;
    try {
      const min = await withSignedSlot(async () => {
        if (!cloud.auth.currentUser) return null;
        const f = await withWriteTimeout(
          cloud.fs.collection("ajustes").doc("fundacion").get(), 15000);
        return f.exists ? (f.data().minAppVersion ?? null) : null;
      });
      if (min && appVersionNum(min) > appVersionNum(APP_VERSION)) {
        throw new Error(`Este equipo corre una versión vieja de la app (${APP_VERSION}) y tu nube ya exige ${min} para recuperar el acceso. Actualiza la app primero: cierra la pestaña, vuelve a abrirla y recarga hasta ver ${min} en la pantalla de acceso. Tu código NO se gastó.`);
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes("versión vieja")) throw e;
      /* sin lectura: no bloquear por la puerta de versión */
    }
  }
  const DIVERGED_GUIDANCE = "Este equipo quedó divergido: tu cuenta ya se re-fundó desde otro equipo y la nube tiene otra contraseña. Sal y entra con la contraseña de tu nube (la del equipo que sí sincroniza), o canjea un código de recuperación del papel desde la pantalla de acceso y pon una contraseña nueva: eso vuelve a unir este equipo sin dejar divergido el otro.";
  // Canjes de un juego de códigos recién generado (el texto plano solo
  // existe en este instante): uno por código, para canjearlo también en
  // una instalación limpia, sin espejo local previo.
  async function pushRecoveryCanjes(username, user, plains) {
    if (cloud.mode !== "cloud" || !cloud.fs) return false;
    try {
      const setId = DB.tables.recoveryCodes.find((c) => c.userId === user.id && c.setId)?.setId ?? DB.recoverySetId ?? null;
      for (const plain of plains) {
        await createCanje("rec", username, user, normalizeRecoveryCode(plain), null,
          setId ? { setId } : {});
      }
      return true;
    } catch { return false; }
  }
  // mge-v34: confirma en la nube el juego que nació SOLO en este equipo
  // (generado sin sesión activa y canjeado aquí mismo): las huellas en
  // «credenciales» y un canje por código creado por su DIRECCIÓN
  // guardada (el texto plano ya no existe). Solo corre con la sesión
  // de nube ya probada; al lograrlo se apaga la marca de pendiente.
  async function syncRecoverySetToCloud(user) {
    if (cloud.mode !== "cloud" || !cloud.fs || !user?.username) return false;
    try {
      const okDoc = await pushRecoveryToDoc(user.username, user.id, false);
      let okCanjes = true;
      for (const row of DB.tables.recoveryCodes.filter((c) => c.userId === user.id)) {
        if (!row.canjeId) continue;
        try {
          await createCanjeById(row.canjeId, {
            username: user.username, uid: user.uid ?? null, name: user.name ?? user.username,
            roles: ["Administradora"], kind: "rec", usedAt: row.usedAt ?? null,
            createdByUid: cloud.auth?.currentUser?.uid ?? null,
            ...(row.setId ? { setId: row.setId } : {}),
            createdAt: row.createdAt ?? nowMs(), updatedAt: nowMs(),
          });
        } catch { okCanjes = false; }
      }
      const ok = okDoc && okCanjes;
      if (ok && DB.recoverySyncPending === user.username) {
        delete DB.recoverySyncPending;
        scheduleSave();
      }
      return ok;
    } catch { return false; }
  }

  // mge-v35: baja el espejo del juego del papel desde «credenciales»
  // y recuenta los canjes «rec» sin usar: el contador deja de contar
  // un juego local sombra (generado sin nube en un equipo divergido)
  // que nunca bajaba aunque el código del papel ya se hubiera usado
  // en la nube — la firma del 2026-12-10 11:29 («te quedan 5» tras
  // usar 3 códigos). Solo corre con sesión de administradora probada.
  async function refreshRecoveryMirror(user, usedCodePlain = null) {
    if (cloud.mode !== "cloud" || !cloud.fs || !user?.username) return null;
    try {
      const snap = await withWriteTimeout(
        cloud.fs.collection("credenciales").doc(user.username).get(), 15000);
      const arr = snap?.exists && Array.isArray(snap.data().recovery)
        ? snap.data().recovery.map((e) => ({ ...e })) : null;
      if (arr && usedCodePlain) {
        for (const e of arr) {
          if (!e.usedAt && e.salt && e.hash
            && (await verifyPassword(usedCodePlain, e.salt, e.hash))) {
            e.usedAt = nowMs();
            break;
          }
        }
        try {
          await withWriteTimeout(cloud.fs.collection("credenciales").doc(user.username).set(
            { recovery: arr, updatedAt: nowMs() }, { merge: true }), 15000);
        } catch { /* el canje quemado manda; el espejo se repara al entrar */ }
      }
      if (arr && arr.length > 0) {
        const prevByHash = new Map(DB.tables.recoveryCodes
          .filter((c) => c.userId === user.id).map((c) => [`${c.salt}|${c.hash}`, c]));
        DB.tables.recoveryCodes = DB.tables.recoveryCodes.filter((c) => c.userId !== user.id);
        for (const e of arr) {
          if (!e.salt || !e.hash) continue;
          const prev = prevByHash.get(`${e.salt}|${e.hash}`);
          insertRow("recoveryCodes", {
            userId: user.id, salt: e.salt, hash: e.hash,
            usedAt: e.usedAt ?? null, createdAt: prev?.createdAt ?? nowMs(),
            ...((e.canjeId ?? prev?.canjeId) ? { canjeId: e.canjeId ?? prev.canjeId } : {}),
          });
          dirty.delete(`recoveryCodes:${DB.tables.recoveryCodes[DB.tables.recoveryCodes.length - 1]?.id}`);
        }
      }
      // mge-v36 (evidencia real 2026-12-10, «te quedan 25»): el
      // contador refleja SOLO el juego vigente confirmado (el espejo
      // de «credenciales»), cruzado con el estado real de SUS canjes.
      // Los canjes «rec» de juegos sombra acumulados ya no suman.
      let left = null;
      if (snap?.exists && snap.data().recoverySetId) DB.recoverySetId = snap.data().recoverySetId;
      if (arr && arr.length > 0) {
        const unusedIds = new Set();
        const knownIds = new Set();
        try {
          const qs = await withWriteTimeout(cloud.fs.collection("canjes")
            .where("username", "==", user.username).get(), 15000);
          for (const d of qs.docs) {
            const c = d.data();
            if (c.kind !== "rec") continue;
            knownIds.add(d.id);
            if (!c.usedAt) unusedIds.add(d.id);
          }
        } catch { /* sin listado: manda el espejo */ }
        left = arr.filter((e) => !e.usedAt
          && (!e.canjeId || !knownIds.has(e.canjeId) || unusedIds.has(e.canjeId))).length;
      }
      if (left !== null) {
        DB.recoveryCloudLeft = left;
        DB.recoveryCloudUsername = user.username;
      }
      scheduleSave();
      return left;
    } catch { return null; }
  }
  // mge-v35: el código se quema RECIÉN cuando la reconexión cruzó
  // (o el cambio solo-local/offline quedó hecho): canje de nube,
  // huella local, espejo y contador bajan de verdad, y el historial
  // se escribe ahora — un intento que no cruza no gasta código ni
  // suma un «Sin subir» fantasma.
  async function burnRecoveryAfterBridge(info, { localOnly = false } = {}) {
    const sess = info.sess;
    if (!sess || sess.recoveryPending !== 1) return;
    const plain = recoveryPlainByToken.get(info.token) ?? null;
    const fresh = findRow("users", info.user.id) ?? info.user;
    if (sess.recoveryCanjeId && cloud.mode === "cloud" && cloud.fs && !localOnly) {
      try {
        await withWriteTimeout(cloud.fs.collection("canjes").doc(sess.recoveryCanjeId)
          .update({ usedAt: nowMs() }), 15000);
      } catch { /* ya quemado o sin red: el espejo lo refleja al entrar */ }
    }
    if (sess.recoveryLocalId) {
      const row = DB.tables.recoveryCodes.find((c) => c.id === sess.recoveryLocalId);
      if (row && !row.usedAt) updateRow("recoveryCodes", row.id, { usedAt: nowMs() });
    }
    if (!localOnly && cloud.mode === "cloud") {
      if (sess.recoveryCloud === 1) {
        if (DB.recoverySyncPending === fresh.username) delete DB.recoverySyncPending;
        await refreshRecoveryMirror(fresh, plain);
      } else if (DB.recoverySyncPending === fresh.username) {
        // El juego nació solo en este equipo: se confirma entero ya
        // con este código marcado usado.
        await syncRecoverySetToCloud(fresh);
        DB.recoveryCloudLeft = DB.tables.recoveryCodes
          .filter((c) => c.userId === fresh.id && c.usedAt == null).length;
        DB.recoveryCloudUsername = fresh.username;
      }
    }
    writeHistory([{
      studentName: fresh.name, action: "Recuperó su acceso con un código de recuperación",
      fromGroup: null, toGroup: null, date: todayISO(), roleName: "Administradora",
    }]);
    delete sess.recoveryPending;
    delete sess.recoveryCanjeId;
    delete sess.recoveryLocalId;
    delete sess.recoveryCloud;
    delete sess.recoveryMarkerUid;
    delete sess.recoveryOfflineLocal;
    recoveryPlainByToken.delete(info.token);
    scheduleSave();
    if (!localOnly && cloud.sessionActiva) void pushDirty();
  }

  function toStudentOut(s, teachers, window) {
    return {
      id: s.id, firstNames: s.firstNames, lastNames: s.lastNames, sex: s.sex, level: s.level,
      grade: s.grade, section: s.section, tanda: s.tanda, type: s.type, entryDate: s.entryDate ?? null,
      guardianPhone: s.guardianPhone ?? null,
      missing: parseArr(s.missing), status: s.status, isExample: s.isExample === 1,
      teacherName: deriveTeacher(teachers, s.grade, s.tanda, s.section),
      createdAt: s.createdAt,
      activeFrom: window?.activeFrom ?? s.entryDate ?? isoFromTs(s.createdAt),
      activeUntil: window?.activeUntil ?? null,
    };
  }

  // ------------------------------------------------------------------ getData (réplica del servidor)
  function buildGetData(info, args) {
    let role = info.role;
    let effUserId = info.user.id;
    let previewTeacher = null;
    if (args.viewAsRole) {
      if (info.role !== "Administradora" || !parseArr(info.user.roles).includes("Administradora")) {
        throw new Error("Solo la administradora puede usar «Ver como».");
      }
      role = args.viewAsRole;
      if (args.viewAsUserId) effUserId = args.viewAsUserId;
      // mge-v24: el espejo se resuelve por la identidad EXACTA de la
      // ficha elegida — su uid, que es universal. El id numérico es
      // solo local (cada equipo numera por su cuenta y dos filas
      // pueden compartirlo en una base enferma): resolver por id
      // activó una vez el espejo de OTRA maestra (Paola → Jennifer).
      // El id solo se usa si no llegó uid y es inequívoco (una sola
      // fila con ese número); si es ambiguo, no se adivina a nadie.
      if (args.viewAsTeacherUid) {
        previewTeacher = DB.tables.teachers.find((t) => t.uid === args.viewAsTeacherUid) ?? null;
      } else if (args.viewAsTeacherId) {
        const matches = DB.tables.teachers.filter((t) => t.id === args.viewAsTeacherId);
        previewTeacher = matches.length === 1 ? matches[0] : null;
      }
      if (previewTeacher?.userId) effUserId = previewTeacher.userId;
    }
    const settingsMap = getSettingsMap();
    const cuota = Number(settingsMap["cuota"] ?? "3000") || 3000;
    const mora = Number(settingsMap["mora"] ?? "200") || 200;
    const exampleMode = (settingsMap["example_mode"] ?? "1") === "1";
    const teacherRows = [...DB.tables.teachers].sort((a, b) => a.id - b.id);
    // P22: UN solo criterio de orden para TODOS los equipos: apellidos,
    // nombres, grado, tanda y sección. Sin desempates, dos equipos con los
    // mismos datos podían mostrarlos en distinto orden (el orden local de
    // inserción no es el mismo en cada equipo).
    const allStudents = [...DB.tables.students].sort((a, b) =>
      String(a.lastNames).localeCompare(String(b.lastNames), "es")
      || String(a.firstNames).localeCompare(String(b.firstNames), "es")
      || String(a.grade).localeCompare(String(b.grade), "es")
      || String(a.tanda).localeCompare(String(b.tanda), "es")
      || String(a.section).localeCompare(String(b.section), "es"))
      // mge-v26 (espejo del servidor): el estado EFECTIVO se deriva del
      // TIPO vigente (la regla única de salida) antes de CUALQUIER
      // derivación de esta carga — la copia lleva el status corregido
      // sin tocar la fila guardada: un Transferido/Abandonado/Egresado
      // queda fuera en Matrícula, vigencia, conteos y la lista aunque
      // su status guardado haya quedado desincronizado.
      .map((s) => ({ ...s, status: effectiveStudentStatus(s) }));
    const activeStudents = allStudents.filter((s) => s.status === "activo");
    const isNewType = (t) => t === "Nuevo";
    const isReType = (t) => t === "Reinscrito" || t === "Promovido";
    const continuing = activeStudents.filter((s) => isReType(s.type)).length;
    const gone = allStudents.filter((s) => s.status !== "activo").length;
    // mge-v24: sin base (nadie continúa ni salió aún) NO hay retención
    // que calcular: null → la pantalla muestra «—» (espejo del servidor).
    const retencionPct = continuing + gone > 0 ? Math.round((continuing / (continuing + gone)) * 1000) / 10 : null;
    const groupMap = new Map();
    for (const s of activeStudents) {
      const key = `${s.grade}|${s.section}|${s.tanda}`;
      const g = groupMap.get(key) ?? { grade: s.grade, section: s.section, tanda: s.tanda, ninos: 0, ninas: 0, total: 0 };
      if (s.sex === "M") g.ninos += 1; else g.ninas += 1;
      g.total += 1;
      groupMap.set(key, g);
    }
    // Matrícula por vigencia: derivada de entryDate + historyLog (igual que el servidor).
    const allHistRows = [...DB.tables.historyLog].sort((a, b) => (a.date === b.date ? a.id - b.id : a.date < b.date ? -1 : 1));
    const ENTRY_ACTIONS = new Set(["Inscrito", "Reinscrito", "Pasa a reinscrito (nuevo año)"]);
    const EXIT_ACTIONS = new Set(["Transferido", "Abandonado", "Egresado", "Promovido a egresado", "Promovido"]);
    const nameKey = (s) => `${s.firstNames} ${s.lastNames}`;
    const movsByStudent = new Map();
    // v28 (D3): TODOS los estudiantes por nombre (ver servidor): el
    // sexo de una línea del historial es el del estudiante del
    // movimiento, no el del primer tocayo de la lista.
    const studentsByNameAll = new Map();
    for (const s of allStudents) {
      const arr = studentsByNameAll.get(nameKey(s)) ?? [];
      arr.push(s);
      studentsByNameAll.set(nameKey(s), arr);
    }
    for (const h of allHistRows) {
      const arr = movsByStudent.get(h.studentName) ?? [];
      arr.push({ date: h.date, action: h.action, from: parseGroupLabel(h.fromGroup), to: parseGroupLabel(h.toGroup) });
      movsByStudent.set(h.studentName, arr);
    }
    const currentGroupOf = (s) => ({ grade: s.grade, section: s.section, tanda: s.tanda });
    const groupAt = (s, dateISO) => {
      const movs = movsByStudent.get(nameKey(s)) ?? [];
      let g = currentGroupOf(s);
      if (s.status !== "activo") {
        const exits = movs.filter((m) => EXIT_ACTIONS.has(m.action));
        const last = exits[exits.length - 1];
        if (last?.from) g = last.from;
      }
      for (let i = movs.length - 1; i >= 0; i--) {
        const m = movs[i];
        if (!m) continue;
        if (m.date <= dateISO) break;
        if (m.from) g = m.from;
      }
      return g;
    };
    // v28 (D3): sexo real del estudiante de un asiento del historial
    // (mismo criterio que el servidor; con tocayos manda el grupo del
    // asiento en su fecha).
    const sexForMovement = (h) => {
      const cands = studentsByNameAll.get(h.studentName) ?? [];
      const first = cands[0];
      if (!first) return "M";
      if (cands.length === 1) return first.sex;
      const to = parseGroupLabel(h.toGroup);
      const from = parseGroupLabel(h.fromGroup);
      const entry = ENTRY_ACTIONS.has(h.action);
      const target = entry ? to : (from ?? to);
      if (target) {
        const byGroupThen = cands.find((s) => sameGroup(groupAt(s, h.date), target));
        if (byGroupThen) return byGroupThen.sex;
        if (entry) {
          const byEntry = cands.find((s) => (s.entryDate ?? isoFromTs(s.createdAt)) === h.date && sameGroup(currentGroupOf(s), target));
          if (byEntry) return byEntry.sex;
        }
        const byCurrent = cands.find((s) => sameGroup(currentGroupOf(s), target));
        if (byCurrent) return byCurrent.sex;
      }
      return first.sex;
    };
    const enrolledInGroupAt = (s, G, dateISO) => {
      const entry = s.entryDate ?? isoFromTs(s.createdAt);
      if (entry > dateISO) return false;
      if (!sameGroup(groupAt(s, dateISO), G)) return false;
      let enrolled = true;
      for (const m of movsByStudent.get(nameKey(s)) ?? []) {
        if (m.date > dateISO) break;
        if (m.date < entry) continue;
        if (EXIT_ACTIONS.has(m.action) && sameGroup(m.from, G)) enrolled = false;
        if (m.action.startsWith("Cambio") && sameGroup(m.from, G)) enrolled = false;
        if ((ENTRY_ACTIONS.has(m.action) || m.action === "Promovido" || m.action.startsWith("Cambio")) && sameGroup(m.to, G)) enrolled = true;
      }
      return enrolled;
    };
    const windows = new Map();
    for (const s of allStudents) {
      const movs = movsByStudent.get(nameKey(s)) ?? [];
      let from = s.entryDate ?? isoFromTs(s.createdAt);
      const cur = groupAt(s, "9999-12-31");
      for (const m of movs) {
        if ((ENTRY_ACTIONS.has(m.action) || m.action === "Promovido" || m.action.startsWith("Cambio")) && sameGroup(m.to, cur) && m.date > from) from = m.date;
      }
      let until = null;
      if (s.status !== "activo") {
        const exits = movs.filter((m) => EXIT_ACTIONS.has(m.action));
        until = exits[exits.length - 1]?.date ?? null;
      }
      windows.set(s.id, { activeFrom: from, activeUntil: until });
    }
    // El año en curso lo manda la configuración registrada (B6): si ya
    // llegó la fecha de inicio de clases del próximo año, el año actual
    // pasa solo al siguiente. Sin fecha registrada, la regla de
    // septiembre de siempre. Editar la configuración NUNCA reetiqueta
    // datos ya guardados: solo gobierna el año en curso en adelante.
    const syConfig = parseSchoolYearConfig(settingsMap);
    let currentSchoolYear = schoolYearForISO(todayISO());
    if (syConfig.startDate && todayISO() >= syConfig.startDate) {
      const cfgYear = schoolYearForISO(syConfig.startDate);
      if (cfgYear > currentSchoolYear) currentSchoolYear = cfgYear;
    }
    const yearsSet = new Set([currentSchoolYear]);
    for (const h of allHistRows) { yearsSet.add(h.schoolYear); yearsSet.add(schoolYearForISO(h.date)); }
    for (const s of allStudents) yearsSet.add(schoolYearForISO(s.entryDate ?? isoFromTs(s.createdAt)));
    const schoolYears = [...yearsSet].sort().reverse();
    const entryText = (sex, reason) => (sex === "M" ? `Ingresó 1 niño (${reason})` : `Ingresó 1 niña (${reason === "Inscrito" ? "Inscrita" : "Reinscrita"})`);
    const exitText = (sex, action) => action === "Transferido"
      ? (sex === "M" ? "Salió 1 niño (Transferido de centro)" : "Salió 1 niña (Transferida de centro)")
      : action === "Abandonado"
        ? (sex === "M" ? "Salió 1 niño (Abandonó el centro)" : "Salió 1 niña (Abandonó el centro)")
        : (sex === "M" ? "Salió 1 niño (Egresado)" : "Salió 1 niña (Egresada)");
    const promovidoText = (sex, to) => `Salió 1 ${sex === "M" ? "niño" : "niña"} (Promovid${sex === "M" ? "o" : "a"}${to ? ` a ${to.grade}` : ""})`;
    const cambioText = (sex, delta) => `${delta === 1 ? "Ingresó" : "Salió"} 1 ${sex === "M" ? "niño" : "niña"} (Cambio de grupo)`;
    let enrollmentHistory = null;
    if (role !== "Coordinadora") {
      // mge-v20: overrides de movimientos (settings, sincronizados):
      // una línea borrada no se emite y, si era el ingreso derivado de
      // un estudiante, ese estudiante pasa a contar en la matrícula
      // INICIAL de su grupo; fecha/texto del override sustituyen.
      const movOverrides = parseMovementOverrides(settingsMap);
      enrollmentHistory = [];
      for (const Y of schoolYears) {
        const startYear = Number(Y.slice(0, 4));
        const cutoff = `${startYear}-09-07`;
        const yearEnd = `${startYear + 1}-08-31`;
        const cand = new Map();
        const addCand = (g) => { if (g) cand.set(`${g.grade}|${g.section}|${g.tanda}`, g); };
        for (const s of allStudents) {
          addCand(groupAt(s, cutoff));
          const entry = s.entryDate ?? isoFromTs(s.createdAt);
          if (entry > cutoff && entry <= yearEnd) addCand(groupAt(s, entry));
          if (Y === currentSchoolYear && s.status === "activo") addCand(currentGroupOf(s));
        }
        for (const h of allHistRows) {
          if (h.date > cutoff && h.date <= yearEnd) { addCand(parseGroupLabel(h.fromGroup)); addCand(parseGroupLabel(h.toGroup)); }
        }
        for (const G of cand.values()) {
          const gSuffix = `${G.grade}|${G.section}|${G.tanda}`;
          let ib = 0, ig = 0;
          for (const s of allStudents) {
            if (enrolledInGroupAt(s, G, cutoff)) { if (s.sex === "M") ib += 1; else ig += 1; }
          }
          const raw = [];
          let ord = 0;
          for (const s of allStudents) {
            const entry = s.entryDate ?? isoFromTs(s.createdAt);
            if (entry <= cutoff || entry > yearEnd) continue;
            if (!sameGroup(groupAt(s, entry), G)) continue;
            const movs = movsByStudent.get(nameKey(s)) ?? [];
            if (movs.some((m) => ENTRY_ACTIONS.has(m.action) && m.date === entry)) continue;
            const key = `ingreso:${s.id}:${gSuffix}`;
            // mge-v20: ingreso borrado por override → el estudiante
            // cuenta en la matrícula inicial de este grupo y su línea
            // no se emite (la aplica el filtro de overrides de abajo).
            if (movOverrides[key]?.deleted && !enrolledInGroupAt(s, G, cutoff)) {
              if (s.sex === "M") ib += 1; else ig += 1;
            }
            raw.push({ key, date: entry, sex: s.sex, delta: 1, text: entryText(s.sex, s.type === "Reinscrito" ? "Reinscrito" : "Inscrito"), ord: ord++ });
          }
          for (const h of allHistRows) {
            if (h.date <= cutoff || h.date > yearEnd) continue;
            const sex = sexForMovement(h);
            const from = parseGroupLabel(h.fromGroup);
            const to = parseGroupLabel(h.toGroup);
            const key = `hist:${h.id}:${gSuffix}`;
            if (ENTRY_ACTIONS.has(h.action)) {
              if (sameGroup(to, G)) raw.push({ key, date: h.date, sex, delta: 1, text: entryText(sex, h.action === "Inscrito" ? "Inscrito" : "Reinscrito"), ord: ord++ });
            } else if (h.action === "Transferido" || h.action === "Abandonado" || h.action === "Egresado" || h.action === "Promovido a egresado") {
              if (sameGroup(from, G)) raw.push({ key, date: h.date, sex, delta: -1, text: exitText(sex, h.action), ord: ord++ });
            } else if (h.action === "Promovido") {
              if (sameGroup(from, G)) raw.push({ key, date: h.date, sex, delta: -1, text: promovidoText(sex, to), ord: ord++ });
            } else if (h.action.startsWith("Cambio")) {
              if (sameGroup(from, G)) raw.push({ key, date: h.date, sex, delta: -1, text: cambioText(sex, -1), ord: ord++ });
              if (sameGroup(to, G)) raw.push({ key, date: h.date, sex, delta: 1, text: cambioText(sex, 1), ord: ord++ });
            }
          }
          // mge-v20: los overrides se aplican ANTES de ordenar y de
          // encadenar los conteos: la línea borrada no existe, y la
          // fecha/texto sustituidos mandan en el orden y la lectura.
          const effective = [];
          for (const r of raw) {
            const ov = movOverrides[r.key];
            if (ov?.deleted) continue;
            effective.push({
              ...r,
              date: typeof ov?.date === "string" && ov.date ? ov.date : r.date,
              text: typeof ov?.text === "string" && ov.text ? ov.text : r.text,
            });
          }
          effective.sort((a, b) => (a.date === b.date ? a.ord - b.ord : a.date < b.date ? -1 : 1));
          let cb = ib, cg = ig;
          const lines = effective.map((r) => {
            const prevBoys = cb, prevGirls = cg;
            if (r.delta === 1) { if (r.sex === "M") cb += 1; else cg += 1; }
            else if (r.sex === "M") cb = Math.max(0, cb - 1);
            else cg = Math.max(0, cg - 1);
            return { key: r.key, date: r.date, text: r.text, prevBoys, prevGirls, newBoys: cb, newGirls: cg };
          });
          if (ib + ig === 0 && lines.length === 0) continue;
          enrollmentHistory.push({
            schoolYear: Y, grade: G.grade, section: G.section, tanda: G.tanda,
            teacherName: deriveTeacher(teacherRows, G.grade, G.tanda, G.section),
            initialBoys: ib, initialGirls: ig, currentBoys: cb, currentGirls: cg, movements: lines,
          });
        }
      }
      if (role === "Maestra") {
        const myTeacherRec = previewTeacher ?? teacherRows.find((t) => t.userId === effUserId);
        const myGroups = myTeacherRec ? teacherGroups(myTeacherRec) : new Set();
        const mySections = new Set(myTeacherRec ? parseArr(myTeacherRec.sections) : []);
        enrollmentHistory = enrollmentHistory.filter(
          (g) => myGroups.has(`${g.grade}|${g.tanda}`) && (mySections.size === 0 || mySections.has(g.section)),
        );
        // P6: el historial de movimientos de un grupo lo ve SOLO su
        // maestra TITULAR. Una especialista (o una maestra sin ficha) no
        // recibe los movimientos de ningún grupo: los conteos quedan,
        // las líneas de movimientos van vacías.
        if (!myTeacherRec || myTeacherRec.kind !== "aula") {
          enrollmentHistory = enrollmentHistory.map((g) => ({ ...g, movements: [] }));
        }
      }
      enrollmentHistory.sort((a, b) => a.schoolYear === b.schoolYear
        ? `${a.grade}|${a.tanda}|${a.section}`.localeCompare(`${b.grade}|${b.tanda}|${b.section}`, "es")
        : b.schoolYear.localeCompare(a.schoolYear));
    }
    let ownIds = null;
    if (role === "Maestra") {
      ownIds = previewTeacher ? studentIdsForTeacher(previewTeacher) : ownStudentIds(effUserId);
      const myTeacherRec = previewTeacher ?? teacherRows.find((t) => t.userId === effUserId);
      if (myTeacherRec) {
        const myGroups = teacherGroups(myTeacherRec);
        const mySections = new Set(parseArr(myTeacherRec.sections));
        for (const s of allStudents) {
          if (s.status === "activo" || ownIds.includes(s.id)) continue;
          const movs = movsByStudent.get(nameKey(s)) ?? [];
          const exits = movs.filter((m) => EXIT_ACTIONS.has(m.action));
          const last = exits[exits.length - 1];
          if (last?.from && myGroups.has(`${last.from.grade}|${last.from.tanda}`) && (mySections.size === 0 || mySections.has(last.from.section))) ownIds.push(s.id);
        }
      }
    }
    const visibleStudents = (role === "Administradora" || role === "Directora" || role === "Coordinadora")
      ? allStudents
      : allStudents.filter((s) => (ownIds ?? []).includes(s.id));
    // R-3: la coordinadora jamás recibe el teléfono del tutor en los
    // datos (su lista baja de la vista reducida; esto es la segunda
    // puerta, por si este equipo guardaba copias completas de antes).
    const studentsOut = visibleStudents.map((s) => {
      const out = toStudentOut(s, teacherRows, windows.get(s.id));
      return role === "Coordinadora" ? { ...out, guardianPhone: null } : out;
    });
    const visibleIds = new Set(studentsOut.map((s) => s.id));
    const teacherOut = teacherRows.map((t) => {
      const groups = teacherGroups(t);
      // mge-v24 — CONTEO ÚNICO (espejo del servidor): studentsOfTeacher
      // para TODAS, también las de aula. Antes la de aula contaba por
      // GRUPOS de la ficha: con fichas gemelas cubriendo el mismo
      // grupo, cada una se atribuía a todos sus estudiantes y Roles
      // decía 11/8/5/6 donde Maestros decía 5/0/0/0. Ahora la cifra de
      // Roles, la de Maestros y la del espejo salen de la misma pura.
      const count = studentsOfTeacher(
        { name: t.name, kind: t.kind, grades: parseArr(t.grades), tandas: parseArr(t.tandas), sections: parseArr(t.sections) },
        activeStudents.map((s) => ({ ...s, teacherName: deriveTeacher(teacherRows, s.grade, s.tanda, s.section) })),
      ).length;
      return {
        id: t.id, name: t.name, kind: t.kind,
        // mge-v24: identidad universal de la ficha — «Ver como» se
        // activa por ella, nunca por el id numérico local.
        uid: t.uid ?? null,
        subjects: parseArr(t.subjects),
        // mge-v24: grados y grupos siempre en el orden oficial (P10).
        grades: sortGradesOfficial(parseArr(t.grades)),
        tandas: parseArr(t.tandas), sections: parseArr(t.sections), groups: sortGroupsOfficial([...groups]), room: t.room ?? null,
        userId: t.userId ?? null, isExample: t.isExample === 1, studentCount: count,
      };
    });
    const visibleTeachers = role === "Maestra"
      // mge-v24: la ficha previsualizada se reconoce por su UID, no
      // por el id local: con dos filas compartiendo número local, el
      // espejo muestra SOLO a la elegida (antes se colaban ambas).
      ? teacherOut.filter((t) => (previewTeacher ? (previewTeacher.uid ? t.uid === previewTeacher.uid : t.id === previewTeacher.id) : t.userId === effUserId))
      : teacherOut;
    const canCobros = role === "Administradora" || role === "Directora";
    const canAttendance = role !== "Coordinadora";
    const attRows = canAttendance ? DB.tables.attendance : [];
    const visibleAttendance = role === "Maestra" ? attRows.filter((a) => visibleIds.has(a.studentId)) : attRows;
    const msRows = canCobros ? DB.tables.monthStatus : [];
    const payRows = canCobros ? [...DB.tables.payments].sort((a, b) => b.id - a.id) : [];
    const mpRows = canCobros ? DB.tables.moraPayments : [];
    const achRows = [...DB.tables.achievements].sort((a, b) => b.id - a.id);
    const visibleAch = role === "Maestra" ? achRows.filter((a) => visibleIds.has(a.studentId)) : achRows;
    // Calificaciones de los estudiantes visibles para el rol (B3): la
    // maestra solo recibe las de SUS estudiantes; gestión y coordinadora
    // (solo lectura) reciben todas.
    // P5: y SOLO de SUS asignaturas asignadas en Maestros (la titular, las
    // suyas dentro de sus grupos; la especialista, solo su columna). Las
    // notas de otra asignatura ni siquiera viajan al equipo de la maestra.
    let gradeRows = DB.tables.grades.filter((g) => visibleIds.has(g.studentId));
    if (role === "Maestra") {
      const myTeacherRec = previewTeacher ?? teacherRows.find((t) => t.userId === effUserId);
      const mySubjects = new Set(myTeacherRec ? parseArr(myTeacherRec.subjects) : []);
      gradeRows = gradeRows.filter((g) => mySubjects.has(g.subject));
    }
    const schedRows = [...DB.tables.scheduleEntries].sort((a, b) => (a.weekday - b.weekday) || (a.startMin - b.startMin));
    const eventRows = [...DB.tables.calendarEvents].sort((a, b) => (a.date === b.date ? (a.time ?? "").localeCompare(b.time ?? "") : a.date < b.date ? -1 : 1));
    const categories = [...new Set([...BASE_CATS, ...DB.tables.calendarCategories.map((c) => c.name)])];
    const canCrm = role !== "Maestra";
    const prospectRows = canCrm ? [...DB.tables.crmProspects].sort((a, b) => b.id - a.id) : null;
    const canMaterials = role !== "Coordinadora";
    const matRows = canMaterials ? DB.tables.studentMaterials : [];
    const visibleMaterials = role === "Maestra" ? matRows.filter((m) => visibleIds.has(m.studentId)) : matRows;
    const histRows = (role === "Administradora" || role === "Directora" || role === "Coordinadora")
      ? [...DB.tables.historyLog].sort((a, b) => b.id - a.id).slice(0, 300) : [];
    const importRowList = (role === "Administradora" || role === "Directora")
      ? DB.tables.importRows.filter((r) => r.status === "pendiente").sort((a, b) => a.id - b.id) : [];
    const canApprove = role === "Administradora" || role === "Directora";
    const allUserRows = canApprove ? [...DB.tables.users].sort((a, b) => String(a.name).localeCompare(String(b.name))) : null;
    const userRows = role === "Administradora" && allUserRows ? allUserRows.filter((u) => u.status === "activa") : null;
    const pendingUserRows = allUserRows ? allUserRows.filter((u) => u.status === "pendiente") : null;
    const activeCounts = allUserRows ? activeRoleCounts() : null;
    // B4: la lista de alertas que VE la administradora combina los
    // intentos de ESTE equipo (tabla local) con los de la nube (otros
    // equipos, DB.cloudAlerts): por usuario manda el registro más
    // reciente para el conteo mostrado, pero «locked» se calcula SOLO
    // con los intentos de este equipo — el bloqueo no viaja.
    const failedRows = role === "Administradora" ? (() => {
      // mge-v32: la identidad de la alerta es la clave NORMALIZADA —
      // las variantes legadas («@usuario», mayúsculas) de la tabla
      // local y de la foto de la nube se funden en UNA sola alerta
      // por persona (antes cada variante era una «alerta» distinta y
      // la legada quedaba etiquetada con el accountExists grabado al
      // fallar, aunque la cuenta existiera).
      const byUser = new Map();
      for (const f of DB.tables.failedLogins) {
        const key = normUsername(f.username);
        const lockedHere = f.attempts >= 5 && nowMs() - f.lastAt < 15 * 60 * 1000;
        const cur = byUser.get(key);
        if (!cur) {
          byUser.set(key, {
            username: key, accountExists: f.accountExists, attempts: f.attempts, lastAt: f.lastAt,
            locked: lockedHere,
          });
        } else {
          if ((f.lastAt ?? 0) > (cur.lastAt ?? 0)) {
            cur.accountExists = f.accountExists; cur.attempts = f.attempts; cur.lastAt = f.lastAt;
          }
          cur.locked = cur.locked || lockedHere;
        }
      }
      for (const c of Object.values(DB.cloudAlerts ?? {})) {
        const key = normUsername(c.username);
        const cur = byUser.get(key);
        if (!cur) byUser.set(key, { username: key, accountExists: c.accountExists, attempts: c.attempts, lastAt: c.lastAt, locked: false });
        else if ((c.lastAt ?? 0) > (cur.lastAt ?? 0)) {
          cur.accountExists = c.accountExists; cur.attempts = c.attempts; cur.lastAt = c.lastAt;
        }
      }
      return [...byUser.values()].sort((a, b) => b.lastAt - a.lastAt).filter((f) => f.attempts >= 2);
    })() : null;
    const staffRows = role === "Administradora" ? [...DB.tables.staffMembers].sort((a, b) => String(a.name).localeCompare(String(b.name))) : null;
    // FUENTE ÚNICA DE CONTEOS (regla de la dueña, mge-v13): ningún
    // contador vinculado a estudiantes sale de una tabla guardada por
    // separado que pueda desfasarse de la lista — los «conteos por
    // maestra» (enrollments) se DERIVAN aquí, en vivo, de la MISMA
    // lista de estudiantes activos que este payload entrega a
    // Estudiantes, agrupando por la maestra titular de cada grupo
    // (la misma regla teacherForGroup de la siembra). Antes salían de
    // la tabla teacherEnrollments, que se sincroniza por su cuenta y
    // podía decir una cosa mientras la lista decía otra (en vivo:
    // Inicio «34 inscritos» contra 7 estudiantes en la lista). La
    // tabla sigue existiendo por compatibilidad, pero ya no alimenta
    // ningún total.
    const enrollByKey = new Map();
    for (const s of activeStudents) {
      const teacherName = teacherForGroup(s.grade, s.tanda);
      const key = `${teacherName}|${s.tanda}`;
      const e = enrollByKey.get(key) ?? { teacherName, tanda: s.tanda, boys: 0, girls: 0 };
      if (s.sex === "M") e.boys += 1; else e.girls += 1;
      enrollByKey.set(key, e);
    }
    const enrollRows = [...enrollByKey.values()]
      .sort((a, b) => a.teacherName.localeCompare(b.teacherName, "es") || a.tanda.localeCompare(b.tanda, "es"));
    let matGroups = [...groupMap.values()];
    if (role === "Maestra") {
      const myGroups = new Set();
      const myTeacher = teacherRows.find((t) => (previewTeacher ? (previewTeacher.uid ? t.uid === previewTeacher.uid : t.id === previewTeacher.id) : t.userId === effUserId));
      if (myTeacher) for (const g of teacherGroups(myTeacher)) myGroups.add(g);
      matGroups = matGroups.filter((g) => myGroups.has(`${g.grade}|${g.tanda}`));
    }
    return {
      role, exampleMode,
      settings: {
        cuota, mora,
        methods: parseArr(settingsMap["payment_methods"] ?? "[]"),
        concepts: parseArr(settingsMap["payment_concepts"] ?? "[]"),
        materialsList: parseArr(settingsMap["materials_list"] ?? "[]"),
        cobrosStart: settingsMap["cobros_start"] ?? "2026-10",
        priceHistory: parsePriceHistory(settingsMap),
      },
      students: studentsOut,
      teachers: visibleTeachers,
      enrollments: enrollRows.map((e) => ({ teacherName: e.teacherName, tanda: e.tanda, boys: e.boys, girls: e.girls })),
      attendance: visibleAttendance.map((a) => ({ studentId: a.studentId, date: a.date, status: a.status })),
      monthStatus: msRows.map((m) => ({ studentId: m.studentId, year: m.year, month: m.month, status: m.status, payDate: m.payDate ?? null, moraFrom: m.moraFrom ?? null, moraTo: m.moraTo ?? null })),
      payments: payRows.map((p) => ({
        id: p.id, studentId: p.studentId, year: p.year ?? null, month: p.month ?? null, payDate: p.payDate,
        concepts: parseArr(p.concepts), uniformSub: p.uniformSub ?? null, method: p.method,
        receiptLast4: p.receiptLast4 ?? null, receiptHolder: p.receiptHolder ?? null,
        note: p.note ?? null,
        // Blindaje anti-NaN: los montos siempre salen como números.
        amountMonthly: Number(p.amountMonthly) || 0, amountMora: Number(p.amountMora) || 0, amountExtra: Number(p.amountExtra) || 0,
        extraAmounts: parseExtraAmounts(p.extraAmounts),
      })),
      moraPayments: mpRows.map((m) => ({ studentId: m.studentId, originYear: m.originYear, originMonth: m.originMonth, amount: Number(m.amount) || 0, payDate: m.payDate, paymentId: m.paymentId ?? null })),
      // P17: aplicación de la mensualidad de cada pago a los meses que cubre.
      paymentApplications: canCobros ? DB.tables.paymentApplications.map((a) => ({
        paymentId: a.paymentId, studentId: a.studentId, year: a.year, month: a.month, amount: Number(a.amount) || 0,
      })) : [],
      achievements: visibleAch.map((a) => ({ id: a.id, studentId: a.studentId, title: a.title, description: a.description ?? null, date: a.date, createdBy: a.createdBy })),
      schedule: schedRows.map((s) => ({
        id: s.id, grade: s.grade, section: s.section, tanda: s.tanda, weekday: s.weekday,
        startMin: s.startMin, endMin: s.endMin, subject: s.subject, teacherName: deriveEntryTeacher(teacherRows, s), room: s.room ?? null,
        unavailable: s.unavailable === 1,
      })),
      grades: gradeRows.map((g) => ({
        studentId: g.studentId, subject: g.subject, period: g.period, value: g.value ?? null,
      })),
      schoolYearConfig: syConfig,
      // mge-v20: la jornada vigente (settings «jornada» o la de
      // siempre si nunca se guardó una).
      jornada: parseJornada(settingsMap["jornada"]),
      events: eventRows.map((e) => ({ id: e.id, title: e.title, date: e.date, time: e.time ?? null, category: e.category })),
      categories,
      prospects: prospectRows ? prospectRows.map((p) => ({
        id: p.id, childName: p.childName, parentName: p.parentName ?? null, phone: p.phone ?? null,
        gradeInterest: p.gradeInterest ?? null, stage: p.stage, status: p.status, reason: p.reason ?? null,
        prevStage: p.prevStage ?? null, notes: p.notes ?? null, createdAt: p.createdAt,
      })) : null,
      materials: visibleMaterials.map((m) => ({ studentId: m.studentId, situation: m.situation, items: parseArr(m.items), date: m.date ?? null, amount: m.amount ?? null })),
      history: histRows.map((h) => ({ id: h.id, studentName: h.studentName, action: h.action, fromGroup: h.fromGroup ?? null, toGroup: h.toGroup ?? null, date: h.date, schoolYear: h.schoolYear, roleName: h.roleName })),
      imports: importRowList.map((r) => {
        let payload = {};
        try {
          const v = JSON.parse(r.payload);
          for (const [k, val] of Object.entries(v)) payload[k] = typeof val === "string" ? val : String(val ?? "");
        } catch { payload = {}; }
        return { id: r.id, payload, missing: parseArr(r.missing), source: r.source ?? null, status: r.status };
      }),
      users: userRows ? userRows.map((u) => ({ id: u.id, name: u.name, username: u.username, roles: parseArr(u.roles), mustChangePassword: u.mustChangePassword === 1, teacherLinked: userHasLiveTeacher(DB.tables.teachers, u) })) : null,
      loginAlerts: failedRows ? failedRows.map((f) => {
        // mge-v32: la cuenta se busca por la clave NORMALIZADA y
        // «existe» se calcula EN VIVO contra las cuentas de hoy — una
        // alerta legada («@dirauditoria») de una cuenta real jamás se
        // etiqueta «Usuario no existe» por el flag grabado al fallar.
        const acct = (allUserRows ?? []).find((u) => normUsername(u.username) === f.username);
        return {
          username: f.username, accountExists: !!acct, attempts: f.attempts, lastAt: f.lastAt,
          // mge-v32: la administradora puede descartar CUALQUIER aviso
          // (el descarte borra la alerta y sus variantes; nunca toca
          // la cuenta). Antes el payload ofrecía la ✕ para la alerta
          // legada (no encontraba la cuenta con la clave cruda) y el
          // handler la rechazaba (la encontraba con la normalizada):
          // la ✕ «no funcionaba» en vivo.
          dismissible: true,
          // B4: el bloqueo mostrado es SOLO el de este equipo (la fila
          // combinada ya lo trae calculado así en failedRows).
          locked: f.locked === true,
        };
      }) : null,
      staff: staffRows ? staffRows.map((m) => ({ id: m.id, name: m.name, role: m.role, userId: m.userId ?? null })) : null,
      pendingRequests: pendingUserRows ? [...pendingUserRows].sort((a, b) => a.createdAt - b.createdAt).map((u) => ({
        id: u.id, name: u.name, username: u.username, role: parseArr(u.roles)[0] ?? "Maestra", createdAt: u.createdAt,
      })) : null,
      roleLimits: activeCounts ? ROLES.map((r) => ({ role: r, used: activeCounts[r], max: ROLE_LIMITS[r] })) : null,
      matricula: (role === "Coordinadora" || role === "Administradora" || role === "Directora")
        ? {
            total: activeStudents.length,
            nuevosNinos: activeStudents.filter((s) => isNewType(s.type) && s.sex === "M").length,
            nuevosNinas: activeStudents.filter((s) => isNewType(s.type) && s.sex === "F").length,
            reinscritosNinos: activeStudents.filter((s) => isReType(s.type) && s.sex === "M").length,
            reinscritosNinas: activeStudents.filter((s) => isReType(s.type) && s.sex === "F").length,
            retencionPct, groups: matGroups,
          }
        : { total: 0, nuevosNinos: 0, nuevosNinas: 0, reinscritosNinos: 0, reinscritosNinas: 0, retencionPct: 0, groups: matGroups },
      currentSchoolYear,
      schoolYears,
      enrollmentHistory,
      // P3: recordatorios que ESTA persona ya marcó como entendidos (la
      // sesión real, no la del «Ver como»): el contador de pendientes del
      // icono y de Inicio sale de aquí.
      myReminderAcks: DB.tables.reminderAcks
        .filter((a) => a.username === info.user.username)
        .map((a) => a.eventId),
      // P2: códigos de recuperación sin usar de la Administradora (-1 si
      // no aplica a esta sesión).
      // mge-v35: si la nube ya contó los canjes del papel para esta
      // cuenta (y no hay un juego local pendiente de confirmar), ese
      // conteo manda sobre el juego local sombra de un equipo
      // divergido, que nunca decrementaba.
      recoveryCodesLeft: role === "Administradora" && parseArr(info.user.roles).includes("Administradora")
        ? (DB.recoveryCloudUsername === info.user.username
            && typeof DB.recoveryCloudLeft === "number"
            && DB.recoverySyncPending !== info.user.username
          ? DB.recoveryCloudLeft
          : DB.tables.recoveryCodes.filter((c) => c.userId === info.user.id && c.usedAt == null).length)
        : -1,
      // P22: estado REAL de la sincronización de ESTE equipo, para que la
      // app lo muestre (sincronizado / sincronizando / sin subir) en vez
      // de fingir que todo lo guardado ya está en la nube.
      cloudSync: cloudSyncInfo(),
    };
  }

  // ------------------------------------------------------------------ acciones de datos
  const ok = { ok: true };
  const Actions = {
    ensureSeedData: async () => { ensureSeed(); return ok; },

    getData: async (args) => {
      const info = requireSession(args.token);
      return buildGetData(info, args);
    },

    // P3: «Marcar como entendido» — el recordatorio deja de contar en los
    // pendientes de ESTA persona (icono e Inicio). El estado es por
    // persona, se guarda local y se sincroniza (colección «entendidos»).
    ackReminder: async (args) => {
      const info = requireSession(args.token);
      if (!DB.tables.reminderAcks.some((a) => a.username === info.user.username && a.eventId === args.eventId)) {
        insertRow("reminderAcks", { username: info.user.username, eventId: args.eventId, ackedAt: nowMs() });
      }
      return ok;
    },

    // ---------- Estudiantes ----------
    saveStudent: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      const values = {
        firstNames: args.firstNames, lastNames: args.lastNames, sex: args.sex, level: args.level,
        grade: args.grade, section: args.section, tanda: args.tanda, type: args.type,
        entryDate: args.entryDate ?? null,
        guardianPhone: args.guardianPhone?.trim() ? args.guardianPhone.trim() : null,
        missing: JSON.stringify(missingFromValues(args.entryDate ?? null)),
      };
      const fullNameStr = `${args.firstNames} ${args.lastNames}`;
      const groupStr = groupLabel({ grade: args.grade, section: args.section, tanda: args.tanda });
      if (args.id) {
        const old = findRow("students", args.id);
        // P6: la fecha de ingreso al centro NUNCA se mueve — si el
        // estudiante ya la tiene, una edición la conserva tal cual (solo
        // se puede COMPLETAR cuando aún falta).
        if (old?.entryDate) values.entryDate = old.entryDate;
        let status;
        if (old && args.type !== old.type) {
          status = isOutOfCenterType(args.type) ? "historial" : "activo";
        }
        // mge-v26 (ampliación) — LA FOTO DEL «ANTES»: updateRow muta la
        // fila EN SITIO y «old» es esa misma fila, así que tras guardar,
        // old.type ya decía el tipo NUEVO y la condición «el tipo
        // cambió» daba falsa: en este motor la edición NUNCA escribió
        // ni el movimiento de salida ni asiento alguno (la auditoría en
        // vivo del 2026-12-03 lo vio: transferir y revertir dejaba el
        // Historial vacío; el servidor no sufría esto porque su «old»
        // es una copia de la consulta). Todo el bloque de abajo lee la
        // foto, nunca la fila ya mutada.
        const oldBefore = old ? { ...old } : null;
        updateRow("students", args.id, status ? { ...values, status } : values);
        if (oldBefore) {
          const today = todayISO();
          const oldGroup = groupLabel(oldBefore);
          // mge-v26 (espejo del servidor): las ramas de movimiento
          // miran el estado EFECTIVO (el del tipo vigente), no el
          // status guardado — con el status desincronizado, una salida
          // real no dejaba ni el movimiento ni rastro en el Historial.
          const oldEff = effectiveStudentStatus(oldBefore);
          // mge-v26 (ampliación, espejo del servidor): TODO cambio de
          // TIPO deja su asiento en el Historial — tipo anterior →
          // tipo nuevo, quién y cuándo. La acción «Tipo: …» es INERTE
          // para la derivación de la bitácora (no es ingreso, ni
          // salida, ni empieza por «Cambio», y no lleva grupos).
          if (args.type !== oldBefore.type) {
            writeHistory([{
              studentName: fullNameStr,
              action: `Tipo: ${oldBefore.type} → ${args.type}`,
              fromGroup: null, toGroup: null,
              roleName: `${info.role} · ${info.user.name}`,
              date: today,
            }]);
          }
          const completesEntry = oldEff === "activo" && !oldBefore.entryDate && !!args.entryDate
            && !isOutOfCenterType(args.type);
          if (completesEntry) {
            const prior = DB.tables.historyLog.filter((h) => h.studentName === `${oldBefore.firstNames} ${oldBefore.lastNames}`);
            const hasEntry = prior.some((h) => h.action === "Inscrito" || h.action === "Reinscrito");
            if (!hasEntry) {
              writeHistory([{ studentName: fullNameStr, action: args.type === "Reinscrito" ? "Reinscrito" : "Inscrito", fromGroup: null, toGroup: groupStr, roleName: info.role, date: args.entryDate }]);
            }
          } else if (oldEff === "activo" && isOutOfCenterType(args.type) && args.type !== oldBefore.type) {
            writeHistory([{ studentName: fullNameStr, action: args.type, fromGroup: oldGroup, toGroup: null, roleName: info.role, date: today }]);
          } else if (oldEff !== "activo" && status === "activo") {
            writeHistory([{ studentName: fullNameStr, action: "Reinscrito", fromGroup: null, toGroup: groupStr, roleName: info.role, date: args.entryDate ?? today }]);
          } else if (oldEff === "activo" && oldGroup !== groupStr) {
            writeHistory([{ studentName: fullNameStr, action: "Cambio de grupo", fromGroup: oldGroup, toGroup: groupStr, roleName: info.role, date: today }]);
          }
        }
        return { id: args.id };
      }
      const goesHistory = isOutOfCenterType(args.type);
      const row = insertRow("students", { ...values, status: goesHistory ? "historial" : "activo", isExample: 0, createdAt: nowMs() });
      if (!goesHistory && args.entryDate) {
        const action = args.type === "Reinscrito" ? "Reinscrito" : args.type === "Promovido" ? "Promovido" : "Inscrito";
        writeHistory([{ studentName: fullNameStr, action, fromGroup: null, toGroup: groupStr, roleName: info.role, date: args.entryDate }]);
      }
      return { id: row.id };
    },

    deleteStudent: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      for (const t of ["attendance", "monthStatus", "payments", "moraPayments", "achievements", "grades"]) {
        for (const r of [...DB.tables[t]]) if (r.studentId === args.id) deleteRow(t, r.id);
      }
      for (const r of [...DB.tables.studentMaterials]) if (r.studentId === args.id) deleteRow("studentMaterials", r.studentId);
      // mge-v22: borrado EXPRESO sobre este estudiante — su tumba
      // lleva el sello que los demás equipos obedecen.
      deleteRow("students", args.id, { explicit: true });
      return ok;
    },

    bulkStudentAction: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      const NEXT = { "Pre-Kínder": "Kínder", "Kínder": "Pre-Primero", "Pre-Primero": "1.º", "1.º": "2.º", "2.º": "3.º", "3.º": "4.º", "4.º": "5.º", "5.º": "Egresado" };
      const rows = DB.tables.students.filter((s) => args.ids.includes(s.id));
      const hist = [];
      let changed = 0;
      for (const s of rows) {
        const from = groupLabel(s);
        let update = null, actionLabel = "", to = from;
        if (args.action === "promover") {
          const next = NEXT[s.grade];
          if (!next) continue;
          if (next === "Egresado") {
            update = { type: "Egresado", status: "historial" };
            actionLabel = "Promovido a egresado"; to = "Egresado";
          } else {
            const level = ["Pre-Kínder", "Kínder", "Pre-Primero"].includes(next) ? "Inicial" : "Primaria";
            const tandaOk = !(next === "2.º" && s.tanda === "Vespertina") && !(next === "4.º" && s.tanda === "Matutina") && !(next === "5.º" && s.tanda === "Vespertina");
            update = { grade: next, level, type: "Promovido", ...(tandaOk ? {} : { tanda: next === "4.º" ? "Vespertina" : "Matutina" }) };
            actionLabel = "Promovido";
            to = groupLabel({ grade: next, section: s.section, tanda: update.tanda ?? s.tanda });
          }
        } else if (args.action === "reprobado") {
          update = { type: "Reprobado" }; actionLabel = "Reprobado";
        } else if (args.action === "cambiar_tanda" && args.targetTanda) {
          update = { tanda: args.targetTanda }; actionLabel = "Cambio de tanda";
          to = groupLabel({ grade: s.grade, section: s.section, tanda: args.targetTanda });
        } else if (args.action === "cambiar_grado" && args.targetGrade) {
          const level = ["Pre-Kínder", "Kínder", "Pre-Primero"].includes(args.targetGrade) ? "Inicial" : "Primaria";
          update = { grade: args.targetGrade, level }; actionLabel = "Cambio de grado";
          to = groupLabel({ grade: args.targetGrade, section: s.section, tanda: s.tanda });
        } else if (args.action === "transferido") {
          update = { type: "Transferido", status: "historial" }; actionLabel = "Transferido"; to = "Fuera del centro (historial)";
        } else if (args.action === "abandonado") {
          update = { type: "Abandonado", status: "historial" }; actionLabel = "Abandonado"; to = "Fuera del centro (historial)";
        } else if (args.action === "reinscrito") {
          update = { type: "Reinscrito", status: "activo" }; actionLabel = "Pasa a reinscrito (nuevo año)";
        }
        if (!update) continue;
        updateRow("students", s.id, update);
        hist.push({ studentName: `${s.firstNames} ${s.lastNames}`, action: actionLabel, fromGroup: from, toGroup: to, roleName: info.role });
        changed += 1;
      }
      writeHistory(hist);
      return { changed };
    },

    // ---------- Importación ----------
    addImportRows: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      for (const r of args.rows) {
        insertRow("importRows", { payload: JSON.stringify(r.payload), missing: JSON.stringify(r.missing), source: args.source, status: "pendiente", createdAt: nowMs() });
      }
      return { added: args.rows.length };
    },
    updateImportRow: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      updateRow("importRows", args.id, { payload: JSON.stringify(args.payload), missing: JSON.stringify(args.missing) });
      return ok;
    },
    incorporateImportRow: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      const row = findRow("importRows", args.id);
      if (!row) throw new Error("La fila ya no está pendiente.");
      const p = JSON.parse(row.payload);
      const missing = parseArr(row.missing).filter((f) => ["firstNames", "lastNames", "sex", "grade", "tanda", "entryDate"].includes(f));
      // S-1: la puerta de importación usa la MISMA clave natural que
      // todas las demás (nombre normalizado + grado + sección + tanda +
      // fecha de ingreso): lo que ya está en la lista no entra dos veces.
      const candidateKey = studentNaturalKey({
        firstNames: p["firstNames"] ?? "", lastNames: p["lastNames"] ?? "",
        grade: p["grade"] ?? "", section: p["section"] ?? "A", tanda: p["tanda"] ?? "",
        entryDate: p["entryDate"] || null,
      });
      const dup = DB.tables.students.find((s) => studentNaturalKey(s) === candidateKey);
      if (dup) {
        updateRow("importRows", args.id, { status: "duplicado" });
        return { studentId: dup.id, duplicate: true, missing: [] };
      }
      const type = p["type"] ?? "Nuevo";
      const goesHistory = isOutOfCenterType(type);
      const inserted = insertRow("students", {
        firstNames: p["firstNames"] ?? "", lastNames: p["lastNames"] ?? "",
        sex: p["sex"] === "M" ? "M" : "F",
        level: p["level"] ?? (["Pre-Kínder", "Kínder", "Pre-Primero"].includes(p["grade"] ?? "") ? "Inicial" : "Primaria"),
        grade: p["grade"] ?? "", section: p["section"] ?? "A", tanda: p["tanda"] ?? "Matutina",
        type, entryDate: p["entryDate"] || null,
        guardianPhone: p["guardianPhone"]?.trim() ? p["guardianPhone"].trim() : null,
        missing: JSON.stringify(missing),
        status: goesHistory ? "historial" : "activo", isExample: 0, createdAt: nowMs(),
      });
      if (!goesHistory && p["entryDate"]) {
        writeHistory([{
          studentName: `${p["firstNames"] ?? ""} ${p["lastNames"] ?? ""}`,
          action: type === "Reinscrito" ? "Reinscrito" : "Inscrito",
          fromGroup: null,
          toGroup: groupLabel({ grade: p["grade"] ?? "", section: p["section"] ?? "A", tanda: p["tanda"] ?? "Matutina" }),
          roleName: info.role, date: p["entryDate"],
        }]);
      }
      updateRow("importRows", args.id, { status: "incorporado" });
      return { studentId: inserted.id, duplicate: false, missing };
    },
    deleteImportRow: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      deleteRow("importRows", args.id);
      return ok;
    },
    initialRealLoad: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      // mge-v21: antes de borrar, la foto de la nube se materializa
      // COMPLETA en este equipo (bajada forzada): todo documento
      // operativo que la nube guarde queda como fila local, y su
      // borrado de abajo genera la tumba que lo retira TAMBIÉN de la
      // nube, por el empuje con prioridad y lotes de la v19 — como
      // hace wipeSchoolData. Sin red, el borrado local manda y la
      // pasada de huérfanos de la próxima entrada termina el trabajo.
      if (cloud.mode === "cloud" && cloud.sessionActiva) {
        try { await pullAll("Administradora", null, true); } catch { /* sin red: se sigue con la foto local */ }
      }
      // ── mge-v23: LA CARGA DEJA EXACTAMENTE LA LISTA DEL ARCHIVO ──
      // Hasta v22 la carga solo retiraba a los estudiantes DE EJEMPLO
      // (isExample === 1): su contrato suponía en silencio que antes
      // de la carga la tabla solo contenía ejemplos. En un sistema ya
      // real — o dañado, como tras el incidente del 2026-12-01 — los
      // estudiantes reales preexistentes NO se retiraban y la lista
      // nueva entraba AL LADO (127 nuevos + 52 supervivientes = 179,
      // con parejas del mismo niño en la bandeja). Ahora:
      // (1) se purga la cola de subida de todas las tablas que la
      //     carga toca — como hace el vaciado — para que ninguna
      //     operación encolada ANTES de la carga resucite después a
      //     un estudiante retirado;
      // (2) cada fila del archivo RECLAMA al estudiante real
      //     preexistente que sea el mismo niño por la CLAVE DÉBIL
      //     (nombre + grado + sección + tanda, SIN la fecha de
      //     ingreso: la clave natural la incluye, y una copia con la
      //     fecha ya completada a mano jamás compartiría clave ni uid
      //     determinista con la fila del archivo). El reclamado se
      //     CONSERVA — su identidad y sus hijos no se tocan — y se
      //     actualiza con los datos del archivo, sin perder lo ya
      //     completado que el archivo no traiga (su fecha de ingreso,
      //     el teléfono de su tutor);
      // (3) todo preexistente NO reclamado (ejemplos incluidos) se
      //     retira con sus hijos y tumba sellada: tras la carga, el
      //     sistema contiene EXACTAMENTE los estudiantes del archivo.
      const LOAD_TABLES = new Set(["students", "attendance", "monthStatus", "payments", "paymentApplications", "moraPayments", "achievements", "grades", "studentMaterials", "scheduleEntries", "crmProspects", "calendarEvents", "importRows", "teacherEnrollments", "historyLog", "reminderAcks"]);
      for (const key of [...dirty]) {
        const table = key.startsWith("del:") ? key.split(":")[1] : key.slice(0, key.indexOf(":"));
        if (LOAD_TABLES.has(table)) dirty.delete(key);
      }
      const unclaimed = new Map(); // clave débil -> estudiantes reales preexistentes
      for (const s of DB.tables.students) {
        if (s.isExample === 1) continue; // los ejemplos nunca se reclaman: siempre se retiran
        const k = studentWeakKey(s);
        const arr = unclaimed.get(k);
        if (arr) arr.push(s); else unclaimed.set(k, [s]);
      }
      // Al reclamar entre gemelos viejos manda el más completo (con
      // fecha de ingreso primero) y luego el más reciente: es el que
      // conserva los datos ya completados del niño.
      for (const arr of unclaimed.values()) {
        arr.sort((a, b) => ((b.entryDate ? 1 : 0) - (a.entryDate ? 1 : 0)) || ((b.updatedAt ?? 0) - (a.updatedAt ?? 0)) || (a.id - b.id));
      }
      const claimedIds = new Set();
      const pairs = args.rows.map((r) => {
        const arr = unclaimed.get(studentWeakKey({ firstNames: r.firstNames, lastNames: r.lastNames, grade: r.grade, section: "A", tanda: r.tanda }));
        let cand = null;
        if (arr) {
          while (arr.length > 0 && !cand) {
            const c = arr.shift();
            if (!claimedIds.has(c.id)) { claimedIds.add(c.id); cand = c; }
          }
        }
        return { r, cand };
      });
      const discardedIds = DB.tables.students.filter((s) => !claimedIds.has(s.id)).map((s) => s.id);
      if (discardedIds.length > 0) {
        // Los hijos caen ANTES que el estudiante (como en el vaciado:
        // el docId de nube de varios hijos se nombra con el uid de su
        // estudiante, y su tumba debe salir con el nombre correcto).
        for (const t of ["attendance", "monthStatus", "payments", "paymentApplications", "moraPayments", "achievements", "grades"]) {
          for (const r of [...DB.tables[t]]) if (discardedIds.includes(r.studentId)) deleteRow(t, r.id);
        }
        for (const r of [...DB.tables.studentMaterials]) if (discardedIds.includes(r.studentId)) deleteRow("studentMaterials", r.studentId);
        // mge-v22/v23: la carga inicial real es un acto expreso de la
        // administradora: las tumbas de los retirados salen selladas.
        for (const id of discardedIds) deleteRow("students", id, { explicit: true });
      }
      // Arranque EN BLANCO (lote 2026-11-30): la carga real no hereda
      // NINGUNA actividad de la etapa de ejemplo — ni bloques de
      // horario armados, ni prospectos, ni actividades de calendario,
      // ni bandeja de importación, ni conteos de matrícula por
      // maestra, ni historial, ni recordatorios marcados. Las
      // maestras reales conservan sus ASIGNACIONES pero quedan sin
      // estudiantes vinculados. El historial se limpia ANTES de
      // registrar los movimientos de ESTA carga (que sí son reales).
      for (const t of ["scheduleEntries", "crmProspects", "calendarEvents", "importRows", "teacherEnrollments", "historyLog", "reminderAcks"]) {
        for (const r of [...DB.tables[t]]) deleteRow(t, r.id ?? r.studentId);
      }
      for (const { r, cand } of pairs) {
        // Lo completado que el archivo no trae se conserva: la fecha
        // de ingreso y el teléfono del tutor del estudiante reclamado.
        const entryDate = r.entryDate ?? cand?.entryDate ?? null;
        const guardianPhone = r.guardianPhone?.trim() ? r.guardianPhone.trim() : (cand?.guardianPhone ?? null);
        const rowMissing = [...(!r.grade ? ["grade"] : []), ...(!entryDate ? ["entryDate"] : [])];
        const values = {
          firstNames: r.firstNames, lastNames: r.lastNames, sex: r.sex,
          level: ["Pre-Kínder", "Kínder", "Pre-Primero"].includes(r.grade) ? "Inicial" : "Primaria",
          grade: r.grade, section: "A", tanda: r.tanda, type: r.type,
          entryDate, guardianPhone,
          missing: JSON.stringify(rowMissing),
          status: isOutOfCenterType(r.type) ? "historial" : "activo",
          isExample: 0,
        };
        if (cand) updateRow("students", cand.id, values);
        else insertRow("students", { ...values, createdAt: nowMs() });
      }
      writeHistory(args.rows
        .filter((r) => !isOutOfCenterType(r.type) && !!r.entryDate)
        .map((r) => ({
          studentName: `${r.firstNames} ${r.lastNames}`,
          action: r.type === "Reinscrito" ? "Reinscrito" : "Inscrito",
          fromGroup: null, toGroup: groupLabel({ grade: r.grade, section: "A", tanda: r.tanda }),
          roleName: info.role, date: r.entryDate,
        })));
      setSetting("example_mode", "0");
      // Sin compuerta de fecha (lote 2026-11-30, reemplaza la regla
      // del 1/12/2026): el piso contable es el mes de INICIO DEL CICLO
      // ESCOLAR vigente (la fecha de inicio de clases configurada, o
      // septiembre del ciclo en curso) y cada estudiante cuenta desde
      // SU mes de ingreso. Los registros reales de meses anteriores a
      // la carga cuentan con todas sus consecuencias.
      const syCfg = parseSchoolYearConfig(getSettingsMap());
      const todayS = todayISO();
      const currentSY = schoolYearForISO(syCfg.startDate && todayS >= syCfg.startDate ? syCfg.startDate : todayS);
      setSetting("cobros_start", syCfg.startDate ? syCfg.startDate.slice(0, 7) : `${currentSY.split("-")[0]}-09`);
      for (const t of DB.tables.teachers) if (t.isExample === 1) updateRow("teachers", t.id, { isExample: 0 });
      // mge-v21: pasada de huérfanos sobre la lista FINAL — los
      // hijos de estudiantes de ejemplo que ya no estaban en la
      // tabla (generaciones retiradas) no sobrevivían a esta carga
      // en ninguna tabla, ni local ni en la nube.
      sweepOrphanChildren();
      scheduleSave();
      schedulePush();
      return { loaded: args.rows.length };
    },
    extractStudentsFromImage: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      // La lectura automática de fotos usa el modelo de la versión de Muse;
      // la copia instalada no tiene ese servicio. La bandeja acepta CSV,
      // Excel, PDF y texto pegado, que sí funcionan sin conexión.
      throw new Error("La lectura de fotos no está disponible en la copia instalada. Sube la lista como Excel, PDF o texto pegado: entra igual a «Pendientes de revisión».");
    },
    storePdf: async (args) => {
      requireSession(args.token);
      const bin = atob(args.dataBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: "application/pdf" });
      return { url: URL.createObjectURL(blob) };
    },

    // ---------- Asistencia ----------
    saveAttendance: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Maestra"]);
      // P20 (espejo del servidor): fin de semana y días «Sin docencia»
      // no admiten marcas para ningún rol.
      const dowAtt = new Date(`${args.date}T12:00:00`).getDay();
      if (dowAtt === 0 || dowAtt === 6) {
        throw new Error("Fin de semana: la asistencia se pasa de lunes a viernes.");
      }
      const noTeach = DB.tables.calendarEvents.find((e) => e.date === args.date && e.category === "Sin docencia");
      if (noTeach) {
        throw new Error(`Sin docencia — ${noTeach.title}: ese día no se pasa asistencia.`);
      }
      let marks = args.marks;
      if (info.role === "Maestra") {
        const own = new Set(ownStudentIds(info.user.id));
        marks = marks.filter((m) => own.has(m.studentId));
      }
      if (marks.length === 0) return { saved: 0 };
      for (const m of marks) {
        const existing = DB.tables.attendance.find((a) => a.studentId === m.studentId && a.date === args.date);
        // P27 (espejo del servidor): status null = desmarcar — la marca
        // se BORRA (con su tumba de sincronización, para que desaparezca
        // también de la nube y de los demás equipos).
        if (m.status == null) {
          if (existing) deleteRow("attendance", existing.id);
          continue;
        }
        if (existing) updateRow("attendance", existing.id, { status: m.status });
        else insertRow("attendance", { studentId: m.studentId, date: args.date, status: m.status });
      }
      return { saved: marks.length };
    },

    // ---------- Logros ----------
    saveAchievement: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Maestra"]);
      if (info.role === "Maestra") {
        const own = new Set(ownStudentIds(info.user.id));
        if (!own.has(args.studentId)) throw new Error("Solo puedes registrar logros de tus estudiantes.");
      }
      if (args.id) {
        const ach = findRow("achievements", args.id);
        if (!ach) throw new Error("Ese logro ya no existe.");
        if (ach.studentId !== args.studentId) throw new Error("Ese logro no es de este estudiante.");
        if (info.role === "Maestra") {
          const own = new Set(ownStudentIds(info.user.id));
          if (!own.has(ach.studentId)) throw new Error("Solo puedes editar logros de tus estudiantes.");
        }
        updateRow("achievements", args.id, { title: args.title, description: args.description ?? null, date: args.date });
        return { id: args.id };
      }
      const teacher = teacherRecordForUser(info.user.id);
      const row = insertRow("achievements", {
        studentId: args.studentId, title: args.title, description: args.description ?? null,
        date: args.date, createdBy: teacher?.name ?? info.user.name, createdAt: nowMs(),
      });
      return { id: row.id };
    },
    deleteAchievement: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Maestra"]);
      if (info.role === "Maestra") {
        const ach = findRow("achievements", args.id);
        const own = new Set(ownStudentIds(info.user.id));
        if (!ach || !own.has(ach.studentId)) throw new Error("Solo puedes eliminar logros de tus estudiantes.");
      }
      deleteRow("achievements", args.id);
      return ok;
    },

    // ---------- Calificaciones (B3) ----------
    saveGrade: async (args) => {
      const info = requireSession(args.token);
      if (info.role === "Coordinadora") throw new Error("Tu rol es de solo lectura en Calificaciones.");
      requireRole(info, ["Administradora", "Directora", "Maestra"]);
      const student = findRow("students", args.studentId);
      if (!student) throw new Error("Ese estudiante ya no está en el registro.");
      // Validación del valor según el nivel: Inicial no lleva números.
      if (args.value !== null && args.value !== "") {
        if (student.level === "Inicial") {
          if (!["L", "EP", "I"].includes(args.value)) throw new Error("En Inicial la nota es literal: L, EP o I.");
          if (args.period === "P4" || args.period === "RP") throw new Error("En Inicial solo hay 3 periodos (P1, P2 y P3).");
        } else {
          const n = Number(args.value);
          if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error("La nota de Primaria es un número entre 0 y 100.");
        }
      }
      if (info.role === "Maestra") {
        // A12: la fuente única es Maestros — la maestra solo edita notas
        // de SUS estudiantes y solo en las asignaturas que tiene
        // asignadas (la titular, las suyas; la especialista, su columna).
        const t = teacherRecordForUser(info.user.id);
        if (!t) throw new Error("Tu cuenta no está vinculada a una maestra.");
        if (!parseArr(t.subjects).includes(args.subject)) {
          throw new Error("Solo puedes editar las notas de tus asignaturas asignadas en Maestros.");
        }
        const own = ownStudentIds(info.user.id);
        if (!own.includes(args.studentId)) throw new Error("Solo puedes editar notas de tus estudiantes.");
      }
      const value = args.value === "" ? null : args.value;
      const row = DB.tables.grades.find((g) => g.studentId === args.studentId && g.subject === args.subject && g.period === args.period);
      if (row) updateRow("grades", row.id, { value });
      else insertRow("grades", { studentId: args.studentId, subject: args.subject, period: args.period, value });
      return ok;
    },

    // ---------- Año escolar configurable (B6) ----------
    saveSchoolYearConfig: async (args) => {
      const info = requireSession(args.token);
      // Excepción deliberada SOLO para esta configuración: también la
      // Directora y la Coordinadora (igualada en las reglas de la nube).
      requireRole(info, ["Administradora", "Directora", "Coordinadora"]);
      const cfg = {
        startDate: args.startDate ?? null,
        primariaCloses: args.primariaCloses ?? [],
        inicialCloses: args.inicialCloses ?? [],
        internalPeriods: args.internalPeriods === 3 ? 3 : 4,
        internalCloses: args.internalPeriods === 3 ? (args.internalCloses ?? []) : [],
      };
      setSetting("school_year_config", JSON.stringify(cfg));
      writeHistory([{
        studentName: "Configuración del año escolar",
        action: `Inicio de clases: ${cfg.startDate ?? "sin registrar"} · Cierre interno: ${cfg.internalPeriods} periodos`,
        fromGroup: null, toGroup: null,
        roleName: `${info.role} · ${info.user.name}`,
        date: todayISO(),
      }]);
      return ok;
    },

    // ---------- Jornada escolar (mge-v20) ----------
    // Los bloques fijos del día viven en settings («jornada») y se
    // sincronizan como cualquier ajuste. Guardar valida igual que la
    // pura parseJornada, pero rechazando en vez de caer a la de
    // siempre: un bloque fuera de la jornada no se guarda.
    saveJornada: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Coordinadora"]);
      const blocks = validateJornadaBlocks(args.blocks);
      if (!blocks) {
        throw new Error("Hay un bloque de la jornada inválido: revisa tanda, nivel, horas (de 0 a 1050, fin no antes del inicio) y nombre (de 1 a 60 caracteres).");
      }
      setSetting("jornada", JSON.stringify(blocks));
      return ok;
    },

    // ---------- Movimientos de matrícula editables (mge-v20) ----------
    // La bitácora de matrícula se DERIVA; lo que la dueña corrige a
    // mano vive como override en settings («movement_overrides»),
    // sincronizado como cualquier ajuste.
    updateEnrollmentMovement: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      if (typeof args.key !== "string" || !args.key) throw new Error("Falta la clave del movimiento.");
      if (args.date != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(args.date))) throw new Error("La fecha del movimiento debe ser AAAA-MM-DD.");
      const map = parseMovementOverrides(getSettingsMap());
      const entry = { ...(map[args.key] ?? {}) };
      if (args.date != null) entry.date = String(args.date);
      if (args.text != null) entry.text = String(args.text);
      map[args.key] = entry;
      setSetting("movement_overrides", JSON.stringify(map));
      return ok;
    },
    deleteEnrollmentMovement: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      if (typeof args.key !== "string" || !args.key) throw new Error("Falta la clave del movimiento.");
      const map = parseMovementOverrides(getSettingsMap());
      map[args.key] = { ...(map[args.key] ?? {}), deleted: true };
      setSetting("movement_overrides", JSON.stringify(map));
      return ok;
    },

    // ---------- Cobros (sin tocar su lógica acordada) ----------
    registerPayment: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      const settingsMap = getSettingsMap();
      const history = parsePriceHistory(settingsMap);
      // mge-v37 (espejo del servidor): cada concepto extra con su
      // monto; uno marcado sin monto no se guarda.
      const norm = normalizeExtraAmounts(args.concepts, args.extraAmounts, args.amountExtra ?? 0);
      if (norm.concepts.length === 0) {
        throw new Error("Escribe el monto de cada concepto marcado, o desmárcalo: sin monto no se puede cobrar.");
      }
      const hasMonthly = norm.concepts.includes("Mensualidad");
      if (hasMonthly && (args.year == null || args.month == null)) {
        throw new Error("Para cobrar la mensualidad hay que indicar el mes.");
      }
      const selected = args.selectedMonths && args.selectedMonths.length > 0 ? args.selectedMonths : null;
      // P17/P18 (espejo del servidor): cobertura actual por mes = lo
      // aplicado por pagos anteriores; un mes marcado Pagado está
      // cubierto entero.
      const appRows = DB.tables.paymentApplications.filter((a) => a.studentId === args.studentId);
      const msRows = DB.tables.monthStatus.filter((r) => r.studentId === args.studentId);
      const appliedOf = (y, m) => {
        const cuotaM = priceForMonthSA(history, y, m).cuota;
        const ms = msRows.find((r) => r.year === y && r.month === m);
        if (ms?.status === "Pagado") return cuotaM;
        const sum = appRows
          .filter((a) => a.year === y && a.month === m)
          .reduce((acc, a) => acc + (Number(a.amount) || 0), 0);
        return Math.min(cuotaM, sum);
      };
      // Vigencia del estudiante (espejo del servidor): antes de su mes
      // de ingreso no se aplica nada, SALVO los meses indicados
      // expresamente en este cobro (los marcados, o el mes cobrado en
      // el reparto automático).
      const stu = DB.tables.students.find((s) => s.id === args.studentId);
      const firstMonthStr = (stu?.entryDate ? stu.entryDate.slice(0, 7) : null)
        ?? (stu ? isoFromTs(stu.createdAt).slice(0, 7) : null);
      let monthlyMoney = 0;
      let plan = null;
      if (hasMonthly) {
        const cuotaTarget = priceForMonthSA(history, args.year, args.month).cuota;
        // Bloqueo de doble cobro: con selección, la guarda mira los
        // meses MARCADOS (un mes completo no se puede marcar); sin
        // selección, el mes cobrado, como siempre.
        if (selected) {
          for (const s of selected) {
            const cuotaM = priceForMonthSA(history, s.year, s.month).cuota;
            if (cuotaM > 0 && appliedOf(s.year, s.month) >= cuotaM) {
              throw new Error("Uno de los meses marcados ya está pagado por completo: no se puede cobrar dos veces. Desmárcalo y sigue.");
            }
          }
        } else if (appliedOf(args.year, args.month) >= cuotaTarget && cuotaTarget > 0) {
          throw new Error("La mensualidad de ese mes ya está pagada: no se puede cobrar dos veces. Otros conceptos sí se pueden cobrar.");
        }
        monthlyMoney = args.amountMonthly ?? cuotaTarget;
        if (monthlyMoney <= 0) throw new Error("Escribe el monto de la mensualidad.");
        plan = planForPaymentSA({
          history, cobrosStart: String(settingsMap["cobros_start"] ?? "2026-10"), firstMonthStr,
          appRows, msRows, studentId: args.studentId, targetYear: args.year, targetMonth: args.month,
          amount: monthlyMoney, selected,
        });
      }
      // M-2 (consolidación 29-11-2026): guarda contra el pago GEMELO
      // idéntico — el mismo envío dos veces (doble toque, reintento)
      // no cobra dos veces: si ya existe un pago con el mismo
      // estudiante, fecha, conceptos, montos, método y recibo creado
      // hace menos de 2 minutos, se devuelve ESE pago y no se crea otro.
      // Con selección (P18), el gemelo además debe tener LAS MISMAS
      // aplicaciones: el mismo dinero marcado para otros meses es otro
      // pago.
      const twin = DB.tables.payments.find((p) => p.studentId === args.studentId
        && p.payDate === args.payDate
        && p.concepts === JSON.stringify(norm.concepts)
        && (p.uniformSub ?? null) === (norm.concepts.includes("Uniformes") ? (args.uniformSub ?? null) : null)
        && p.method === args.method
        && (p.receiptLast4 ?? null) === (args.receiptLast4 ?? null)
        && (p.receiptHolder ?? null) === (args.receiptHolder ?? null)
        && p.amountMonthly === monthlyMoney
        && p.amountMora === (args.amountMora ?? 0)
        && p.amountExtra === norm.amountExtra
        && JSON.stringify(parseExtraAmounts(p.extraAmounts)) === JSON.stringify(norm.extraAmounts)
        && Math.abs(nowMs() - (p.createdAt ?? 0)) < 120000
        && (!selected || !plan || (() => {
          const theirs = appRows.filter((a) => a.paymentId === p.id)
            .map((a) => `${a.year}-${a.month}:${a.amount}`).sort();
          const mine = plan.applications.map((a) => `${a.year}-${a.month}:${a.amount}`).sort();
          return JSON.stringify(theirs) === JSON.stringify(mine);
        })()));
      if (twin) return { paymentId: twin.id };
      const inserted = insertRow("payments", {
        studentId: args.studentId, year: args.year, month: args.month, payDate: args.payDate,
        concepts: JSON.stringify(norm.concepts),
        uniformSub: norm.concepts.includes("Uniformes") ? (args.uniformSub ?? null) : null, method: args.method,
        receiptLast4: args.receiptLast4 ?? null, receiptHolder: args.receiptHolder ?? null,
        amountMonthly: monthlyMoney, amountMora: args.amountMora ?? 0, amountExtra: norm.amountExtra,
        extraAmounts: JSON.stringify(norm.extraAmounts),
        note: args.note ?? null, createdAt: nowMs(),
      });
      const paymentId = inserted.id;
      if (plan) applyMonthlyPlanSA({ paymentId, studentId: args.studentId, payDate: args.payDate, plan });
      applyMoraSA({ studentId: args.studentId, payDate: args.payDate, paymentId, amountMora: args.amountMora ?? 0, pendingMora: args.pendingMora ?? [] });
      return { paymentId };
    },
    // Edición de un pago (P18, espejo del servidor): mismo modelo que
    // registrar — primero se valida con la cobertura SIN este pago,
    // después se revierten sus aplicaciones y moras (reconciliando
    // estados de mes y sellos de mora) y se reaplica todo con los
    // valores nuevos.
    updatePayment: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      const settingsMap = getSettingsMap();
      const history = parsePriceHistory(settingsMap);
      const old = findRow("payments", args.paymentId);
      if (!old) throw new Error("Ese pago ya no existe.");
      const studentId = old.studentId;
      // mge-v37 (espejo del servidor): desglose por concepto extra.
      const norm = normalizeExtraAmounts(args.concepts, args.extraAmounts, args.amountExtra ?? 0);
      if (norm.concepts.length === 0) {
        throw new Error("Escribe el monto de cada concepto marcado, o desmárcalo: sin monto no se puede cobrar.");
      }
      const hasMonthly = norm.concepts.includes("Mensualidad");
      if (hasMonthly && (old.year == null || old.month == null)) {
        throw new Error("Para cobrar la mensualidad hay que indicar el mes.");
      }
      const selected = args.selectedMonths && args.selectedMonths.length > 0 ? args.selectedMonths : null;
      const allApps = DB.tables.paymentApplications.filter((a) => a.studentId === studentId);
      const oldApps = allApps.filter((a) => a.paymentId === args.paymentId);
      const appRows = allApps.filter((a) => a.paymentId !== args.paymentId);
      const oldMora = DB.tables.moraPayments.filter((p) => p.paymentId === args.paymentId);
      const msRowsRaw = DB.tables.monthStatus.filter((r) => r.studentId === studentId);
      const ownMark = (r) => r.status === "Pagado" && r.payDate === old.payDate
        && oldApps.some((a) => a.year === r.year && a.month === r.month);
      const msRows = msRowsRaw.flatMap((r) => {
        if (!ownMark(r)) return [r];
        const cuotaM = priceForMonthSA(history, r.year, r.month).cuota;
        const others = appRows
          .filter((a) => a.year === r.year && a.month === r.month)
          .reduce((acc, a) => acc + (Number(a.amount) || 0), 0);
        if (cuotaM > 0 && others >= cuotaM) return [r];
        return r.moraFrom ? [{ ...r, status: "En mora", payDate: null }] : [];
      });
      // ---------- v28 (D2): edición SOLO de metadatos (espejo del
      // servidor): la cobertura no cambió → las aplicaciones quedan
      // intactas; solo se actualiza la fila y el sello de fecha. ------
      if (args.keepApplications === true) {
        const sameSet = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
        const oldConcepts = (() => { try { return JSON.parse(old.concepts ?? "[]"); } catch { return []; } })();
        const selMonths = selected ? selected.map((s) => `${s.year}-${s.month}`) : null;
        const oldMonths = oldApps.map((a) => `${a.year}-${a.month}`);
        const pendingMora = args.pendingMora ?? [];
        const moraSame = pendingMora.length === 0
          || JSON.stringify(pendingMora.map((p) => `${p.originYear}-${p.originMonth}:${p.amount}`).sort())
            === JSON.stringify(oldMora.map((p) => `${p.originYear}-${p.originMonth}:${p.amount}`).sort());
        const oldExtra = parseExtraAmounts(old.extraAmounts);
        const coverageSame = (args.amountMonthly ?? old.amountMonthly) === old.amountMonthly
          && (args.amountMora ?? 0) === (old.amountMora ?? 0)
          && norm.amountExtra === (old.amountExtra ?? 0)
          && (oldExtra.length === 0
            || JSON.stringify(norm.extraAmounts) === JSON.stringify(oldExtra))
          && sameSet(norm.concepts, oldConcepts)
          && (selMonths === null || JSON.stringify([...new Set(selMonths)].sort()) === JSON.stringify([...new Set(oldMonths)].sort()))
          && moraSame;
        if (coverageSame) {
          updateRow("payments", args.paymentId, {
            payDate: args.payDate, concepts: JSON.stringify(norm.concepts),
            uniformSub: norm.concepts.includes("Uniformes") ? (args.uniformSub ?? null) : null, method: args.method,
            receiptLast4: args.receiptLast4 ?? null, receiptHolder: args.receiptHolder ?? null,
            amountMonthly: old.amountMonthly, amountMora: old.amountMora ?? 0, amountExtra: old.amountExtra ?? 0,
            extraAmounts: JSON.stringify(norm.extraAmounts),
            note: args.note !== undefined ? (args.note ?? null) : (old.note ?? null),
          });
          if (args.payDate !== old.payDate) {
            const ownMonths = new Set(oldApps.map((a) => `${a.year}-${a.month}`));
            for (const r of msRowsRaw) {
              if (r.status === "Pagado" && r.payDate === old.payDate && ownMonths.has(`${r.year}-${r.month}`)) {
                updateRow("monthStatus", r.id, { payDate: args.payDate });
              }
            }
            const ownMoraMonths = new Set(oldMora.map((p) => `${p.originYear}-${p.originMonth}`));
            for (const r of msRowsRaw) {
              if (r.moraTo === old.payDate && ownMoraMonths.has(`${r.year}-${r.month}`)) {
                updateRow("monthStatus", r.id, { moraTo: args.payDate });
              }
            }
            for (const mp of oldMora) updateRow("moraPayments", mp.id, { payDate: args.payDate });
          }
          return { paymentId: args.paymentId };
        }
      }
      const appliedOf = (y, m) => {
        const cuotaM = priceForMonthSA(history, y, m).cuota;
        const ms = msRows.find((r) => r.year === y && r.month === m);
        if (ms?.status === "Pagado") return cuotaM;
        const sum = appRows
          .filter((a) => a.year === y && a.month === m)
          .reduce((acc, a) => acc + (Number(a.amount) || 0), 0);
        return Math.min(cuotaM, sum);
      };
      const stu = DB.tables.students.find((s) => s.id === studentId);
      const firstMonthStr = (stu?.entryDate ? stu.entryDate.slice(0, 7) : null)
        ?? (stu ? isoFromTs(stu.createdAt).slice(0, 7) : null);
      let monthlyMoney = 0;
      let plan = null;
      if (hasMonthly) {
        const cuotaTarget = priceForMonthSA(history, old.year, old.month).cuota;
        monthlyMoney = args.amountMonthly ?? cuotaTarget;
        if (monthlyMoney <= 0) throw new Error("Escribe el monto de la mensualidad.");
        if (selected) {
          // v28 (D2): los meses ya cubiertos por otros pagos salen de
          // la selección en silencio y el reparto se queda dentro de
          // ella; el sobrante sin meses se explica ANTES de tocar nada.
          const effective = selected.filter((s) => {
            const cuotaM = priceForMonthSA(history, s.year, s.month).cuota;
            return !(cuotaM > 0 && appliedOf(s.year, s.month) >= cuotaM);
          });
          if (effective.length === 0) {
            throw new Error("Todos los meses marcados ya están pagados por completo con otros pagos. Marca otros meses o quita el concepto de mensualidad.");
          }
          plan = planForPaymentSA({
            history, cobrosStart: String(settingsMap["cobros_start"] ?? "2026-10"), firstMonthStr,
            appRows, msRows, studentId, targetYear: old.year, targetMonth: old.month,
            amount: monthlyMoney, selected: effective, confineToSelection: true,
          });
          const appliedSum = plan.applications.reduce((acc, a) => acc + a.amount, 0);
          if (appliedSum < monthlyMoney) {
            throw new Error(`Quedan RD$${(monthlyMoney - appliedSum).toLocaleString("en-US")} de mensualidad sin meses por cubrir: marca más meses o reduce el monto de mensualidad.`);
          }
        } else {
          if (appliedOf(old.year, old.month) >= cuotaTarget && cuotaTarget > 0) {
            throw new Error("La mensualidad de ese mes ya está pagada: no se puede cobrar dos veces. Otros conceptos sí se pueden cobrar.");
          }
          plan = planForPaymentSA({
            history, cobrosStart: String(settingsMap["cobros_start"] ?? "2026-10"), firstMonthStr,
            appRows, msRows, studentId, targetYear: old.year, targetMonth: old.month,
            amount: monthlyMoney, selected,
          });
        }
      }
      // Reversión: fuera las aplicaciones y moras de ESTE pago, con su
      // reconciliación de estados de mes y sellos de mora.
      for (const a of oldApps) deleteRow("paymentApplications", a.id);
      for (const mp of oldMora) deleteRow("moraPayments", mp.id);
      const restMora = DB.tables.moraPayments.filter((p) => p.studentId === studentId);
      const affected = new Map();
      for (const a of oldApps) affected.set(`${a.year}-${a.month}`, { year: a.year, month: a.month });
      for (const mp of oldMora) affected.set(`${mp.originYear}-${mp.originMonth}`, { year: mp.originYear, month: mp.originMonth });
      for (const { year: y, month: m } of affected.values()) {
        const ms = msRowsRaw.find((r) => r.year === y && r.month === m);
        if (!ms) continue;
        const cuotaM = priceForMonthSA(history, y, m).cuota;
        const coveredByOthers = appRows
          .filter((a) => a.year === y && a.month === m)
          .reduce((acc, a) => acc + (Number(a.amount) || 0), 0) >= cuotaM && cuotaM > 0;
        const set = {};
        if (ms.status === "Pagado" && ms.payDate === old.payDate && !coveredByOthers) {
          if (ms.moraFrom) { set.status = "En mora"; set.payDate = null; }
          else { deleteRow("monthStatus", ms.id); continue; }
        }
        if (ms.moraTo === old.payDate) {
          const moraPrice = priceForMonthSA(history, y, m).mora;
          const moraPaid = restMora
            .filter((p) => p.originYear === y && p.originMonth === m)
            .reduce((acc, p) => acc + (Number(p.amount) || 0), 0);
          if (moraPaid < moraPrice) set.moraTo = null;
        }
        if (Object.keys(set).length > 0) updateRow("monthStatus", ms.id, set);
      }
      updateRow("payments", args.paymentId, {
        payDate: args.payDate, concepts: JSON.stringify(norm.concepts),
        uniformSub: norm.concepts.includes("Uniformes") ? (args.uniformSub ?? null) : null, method: args.method,
        receiptLast4: args.receiptLast4 ?? null, receiptHolder: args.receiptHolder ?? null,
        amountMonthly: monthlyMoney, amountMora: args.amountMora ?? 0, amountExtra: norm.amountExtra,
        extraAmounts: JSON.stringify(norm.extraAmounts),
        note: args.note !== undefined ? (args.note ?? null) : (old.note ?? null),
      });
      if (plan) applyMonthlyPlanSA({ paymentId: args.paymentId, studentId, payDate: args.payDate, plan });
      applyMoraSA({ studentId, payDate: args.payDate, paymentId: args.paymentId, amountMora: args.amountMora ?? 0, pendingMora: args.pendingMora ?? [] });
      return { paymentId: args.paymentId };
    },
    // Borrar un pago (mge-v20, SOLO Administradora): espejo del
    // servidor — se revierten las aplicaciones y moras del pago con
    // la MISMA reconciliación de estados de mes que usa la reversión
    // de updatePayment, y después se borra el pago.
    deletePayment: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const settingsMap = getSettingsMap();
      const history = parsePriceHistory(settingsMap);
      const old = findRow("payments", args.paymentId);
      if (!old) throw new Error("Ese pago ya no existe.");
      const studentId = old.studentId;
      const allApps = DB.tables.paymentApplications.filter((a) => a.studentId === studentId);
      const oldApps = allApps.filter((a) => a.paymentId === args.paymentId);
      const appRows = allApps.filter((a) => a.paymentId !== args.paymentId);
      const oldMora = DB.tables.moraPayments.filter((p) => p.paymentId === args.paymentId);
      const msRowsRaw = DB.tables.monthStatus.filter((r) => r.studentId === studentId);
      // Reversión: fuera las aplicaciones y moras de ESTE pago, con su
      // reconciliación de estados de mes y sellos de mora.
      for (const a of oldApps) deleteRow("paymentApplications", a.id);
      for (const mp of oldMora) deleteRow("moraPayments", mp.id);
      const restMora = DB.tables.moraPayments.filter((p) => p.studentId === studentId);
      const affected = new Map();
      for (const a of oldApps) affected.set(`${a.year}-${a.month}`, { year: a.year, month: a.month });
      for (const mp of oldMora) affected.set(`${mp.originYear}-${mp.originMonth}`, { year: mp.originYear, month: mp.originMonth });
      for (const { year: y, month: m } of affected.values()) {
        const ms = msRowsRaw.find((r) => r.year === y && r.month === m);
        if (!ms) continue;
        const cuotaM = priceForMonthSA(history, y, m).cuota;
        const coveredByOthers = appRows
          .filter((a) => a.year === y && a.month === m)
          .reduce((acc, a) => acc + (Number(a.amount) || 0), 0) >= cuotaM && cuotaM > 0;
        const set = {};
        if (ms.status === "Pagado" && ms.payDate === old.payDate && !coveredByOthers) {
          if (ms.moraFrom) { set.status = "En mora"; set.payDate = null; }
          else { deleteRow("monthStatus", ms.id); continue; }
        }
        if (ms.moraTo === old.payDate) {
          const moraPrice = priceForMonthSA(history, y, m).mora;
          const moraPaid = restMora
            .filter((p) => p.originYear === y && p.originMonth === m)
            .reduce((acc, p) => acc + (Number(p.amount) || 0), 0);
          if (moraPaid < moraPrice) set.moraTo = null;
        }
        if (Object.keys(set).length > 0) updateRow("monthStatus", ms.id, set);
      }
      deleteRow("payments", args.paymentId);
      return ok;
    },
    setMonthStatus: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      const existing = DB.tables.monthStatus.find((m) => m.studentId === args.studentId && m.year === args.year && m.month === args.month);
      const fields = { status: args.status, payDate: null, moraFrom: args.status === "En mora" ? (args.moraFrom ?? null) : null };
      if (existing) updateRow("monthStatus", existing.id, fields);
      else insertRow("monthStatus", { studentId: args.studentId, year: args.year, month: args.month, moraTo: null, ...fields });
      return ok;
    },
    updateSettings: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      if (args.cuota != null || args.mora != null) {
        // P13: el cambio queda en el historial con el primer mes al que
        // aplica y jamás re-precia meses anteriores.
        const settingsMap = getSettingsMap();
        const history = parsePriceHistory(settingsMap);
        const newCuota = args.cuota ?? (Number(settingsMap["cuota"] ?? "3000") || 3000);
        const newMora = args.mora ?? (Number(settingsMap["mora"] ?? "200") || 200);
        const desde = priceChangeEffectiveFrom();
        const inForce = priceForMonthSA(history, Number(desde.slice(0, 4)), Number(desde.slice(5, 7)));
        if (inForce.cuota !== newCuota || inForce.mora !== newMora) {
          const next = [...history.filter((p) => p.desde !== desde), { desde, cuota: newCuota, mora: newMora }]
            .sort((a, b) => a.desde.localeCompare(b.desde));
          setSetting("price_history", JSON.stringify(next));
        }
      }
      if (args.cuota != null) setSetting("cuota", String(args.cuota));
      if (args.mora != null) setSetting("mora", String(args.mora));
      if (args.methods) setSetting("payment_methods", JSON.stringify(args.methods));
      if (args.concepts) setSetting("payment_concepts", JSON.stringify(args.concepts));
      if (args.materialsList) setSetting("materials_list", JSON.stringify(args.materialsList));
      return ok;
    },

    // ---------- Maestros ----------
    saveTeacher: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Coordinadora"]);
      const cross = [];
      for (const g of args.grades) for (const td of args.tandas) cross.push(`${g}|${td}`);
      let groups = cross;
      if (args.id) {
        const old = findRow("teachers", args.id);
        if (old) {
          const oldGroups = teacherGroups(old);
          const oldCross = new Set();
          for (const g of parseArr(old.grades)) for (const td of parseArr(old.tandas)) oldCross.add(`${g}|${td}`);
          const kept = [...oldGroups].filter((g) => cross.includes(g));
          const added = cross.filter((g) => !oldCross.has(g));
          groups = [...new Set([...kept, ...added])];
        }
      }
      const values = {
        name: args.name, kind: args.kind,
        subjects: JSON.stringify(args.subjects), grades: JSON.stringify(args.grades),
        tandas: JSON.stringify(args.tandas), sections: JSON.stringify(args.sections.length ? args.sections : ["A"]),
        groupsList: JSON.stringify(groups), room: args.room ?? null,
      };
      if (args.id) {
        const old = findRow("teachers", args.id);
        const oldName = old?.name;
        updateRow("teachers", args.id, values);
        if (oldName && oldName !== args.name) {
          // P25 (espejo del servidor): corregir el nombre es corregir
          // ESTA ficha — se propaga a Horarios, a los conteos de
          // matrícula inicial y, si ya tiene cuenta, al nombre de SU
          // cuenta local y de su ficha en la nube (sigue vinculada a
          // esta misma ficha). Nada se crea ni se duplica. El cambio
          // queda en el Historial.
          for (const e of DB.tables.scheduleEntries) {
            if (e.teacherName === oldName) updateRow("scheduleEntries", e.id, { teacherName: args.name });
          }
          // Los conteos se nombran en la nube por el nombre de la
          // maestra (docId «nombre__tanda»): la fila vieja se retira
          // (su documento queda marcado borrado) y nace la misma fila
          // con el nombre nuevo — no queda un conteo fantasma del
          // nombre anterior en ningún equipo.
          for (const e of [...DB.tables.teacherEnrollments]) {
            if (e.teacherName === oldName) {
              const { tanda, boys, girls } = e;
              deleteRow("teacherEnrollments", e.id);
              insertRow("teacherEnrollments", { teacherName: args.name, tanda, boys, girls });
            }
          }
          if (old?.userId) {
            const linked = findRow("users", old.userId);
            if (linked) {
              updateRow("users", linked.id, { name: args.name });
              if (linked.uid && cloud.mode === "cloud") {
                try { await writeProfile(linked.uid, { nombre: args.name, updatedAt: nowMs() }); } catch { /* sin red: el nombre local ya quedó corregido */ }
              }
            }
          }
          writeHistory([{
            studentName: args.name,
            action: "Cambio de nombre de maestra",
            fromGroup: oldName, toGroup: args.name,
            roleName: `${info.role} · ${info.user.name}`,
            date: todayISO(),
          }]);
        }
        void cloud.syncTeacherProfileGrupos(args.id);
        return { id: args.id };
      }
      const row = insertRow("teachers", { ...values, userId: null, isExample: 0 });
      return { id: row.id };
    },
    deleteTeacher: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const t = findRow("teachers", args.id);
      // mge-v20: los conteos guardados a su nombre (teacherEnrollments)
      // caen con la ficha, no quedan huérfanos.
      if (t) {
        for (const e of [...DB.tables.teacherEnrollments]) {
          if (e.teacherName === t.name) deleteRow("teacherEnrollments", e.id);
        }
      }
      // mge-v22: eliminar una maestra es un acto expreso — tumba sellada.
      deleteRow("teachers", args.id, { explicit: true });
      // PUNTO 28: eliminar una ficha (p. ej. una predeterminada que nunca
      // se vinculó) queda registrado en el Historial.
      if (t) {
        writeHistory([{
          studentName: t.name, action: "Ficha de maestra eliminada",
          fromGroup: null, toGroup: null,
          roleName: `${info.role} · ${info.user.name}`, date: todayISO(),
        }]);
      }
      return ok;
    },
    setEnrollment: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const existing = DB.tables.teacherEnrollments.find((e) => e.teacherName === args.teacherName && e.tanda === args.tanda);
      if (existing) updateRow("teacherEnrollments", existing.id, { boys: args.boys, girls: args.girls });
      else insertRow("teacherEnrollments", { teacherName: args.teacherName, tanda: args.tanda, boys: args.boys, girls: args.girls });
      return ok;
    },

    // ---------- Horarios ----------
    saveScheduleEntry: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Coordinadora"]);
      if (args.endMin <= args.startMin) throw new Error("La hora de fin debe ser después de la de inicio.");
      assertWithinJornada(args.tanda, args.startMin, args.endMin);
      const values = {
        grade: args.grade, section: args.section, tanda: args.tanda, weekday: args.weekday,
        startMin: args.startMin, endMin: args.endMin, subject: args.subject,
        teacherName: args.teacherName, room: args.room ?? null,
        unavailable: args.unavailable ? 1 : 0,
      };
      if (args.id) { updateRow("scheduleEntries", args.id, values); return { id: args.id }; }
      const row = insertRow("scheduleEntries", values);
      return { id: row.id };
    },
    deleteScheduleEntry: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      deleteRow("scheduleEntries", args.id);
      return ok;
    },
    replaceSchedule: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Coordinadora"]);
      for (const e of args.entries) {
        if (e.endMin <= e.startMin) throw new Error("Hay un bloque con la hora de fin antes de la de inicio.");
        assertWithinJornada(e.tanda, e.startMin, e.endMin);
      }
      // mge-v23: la guarda de la coordinadora compara bloques
      // DISTINTOS por contenido (collapseScheduleDuplicates): retirar
      // gemelos exactos al reordenar no es «eliminar bloques» —
      // ninguna clase real desaparece —, así que se comparan las
      // identidades distintas de ambos lados.
      if (info.role === "Coordinadora"
        && collapseScheduleDuplicates(args.entries.map((e) => ({ ...e, unavailable: e.unavailable === 1 || e.unavailable === true }))).kept.length
          < collapseScheduleDuplicates(DB.tables.scheduleEntries.map((e) => ({ ...e, unavailable: e.unavailable === 1 }))).kept.length) {
        throw new Error("Tu rol puede editar el horario, pero no eliminar bloques.");
      }
      for (const r of [...DB.tables.scheduleEntries]) deleteRow("scheduleEntries", r.id);
      for (const e of args.entries) insertRow("scheduleEntries", { ...e, room: e.room ?? null, unavailable: e.unavailable ? 1 : 0 });
      return { count: args.entries.length };
    },
    // mge-v21: organización AUTOMÁTICA del horario desde Maestros —
    // genera los bloques que faltan (o todos, si no hay ninguno) en
    // los periodos libres de la jornada guardada, sin choques y sin
    // tocar lo ya colocado a mano. Idempotente: con el horario ya
    // organizado no crea nada.
    generateSchedule: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Coordinadora"]);
      const teachers = DB.tables.teachers.map((t) => ({
        name: t.name, kind: t.kind,
        subjects: parseArr(t.subjects), grades: parseArr(t.grades),
        tandas: parseArr(t.tandas), sections: parseArr(t.sections),
        groups: [...teacherGroups(t)], room: t.room ?? null,
      }));
      const groupMap = new Map();
      for (const s of DB.tables.students) {
        if (s.status !== "activo") continue;
        groupMap.set(`${s.grade}|${s.section}|${s.tanda}`, { grade: s.grade, section: s.section, tanda: s.tanda });
      }
      // mge-v23: PRIMER PASO — colapso de duplicados por contenido.
      // El generador cuenta lo existente por filas: dos generaciones
      // del mismo plan (dos equipos, o sobre bloques semilla) dejaban
      // gemelos exactos conviviendo con identidades distintas y el
      // generador jamás los reducía (solo inserta). Aquí cada gemelo
      // sobrante se retira ANTES de planificar, y el plan se calcula
      // sobre el horario ya limpio. El retiro va SELLADO
      // ({ explicit: true }): es un acto de sistema derivado de la
      // acción expresa de organizar de la administradora/directora/
      // coordinadora — el mismo sello de la carga inicial y del
      // vaciado —, y el blindaje S1–S7 queda intacto: protege
      // estudiantes y maestras de tumbas ajenas, y aquí la tumba es
      // propia, expresa y sobre bloques de horario.
      const existingMapped = DB.tables.scheduleEntries.map((e) => ({
        id: e.id, uid: e.uid ?? null,
        grade: e.grade, section: e.section, tanda: e.tanda, weekday: e.weekday,
        startMin: e.startMin, endMin: e.endMin, subject: e.subject,
        teacherName: e.teacherName, room: e.room ?? null, unavailable: e.unavailable === 1,
      }));
      const collapse = collapseScheduleDuplicates(existingMapped);
      for (const r of collapse.removed) deleteRow("scheduleEntries", r.id, { explicit: true });
      if (collapse.removed.length > 0) {
        writeHistory([{
          studentName: "Horarios",
          action: `Se retiraron ${collapse.removed.length} bloque(s) duplicado(s) del horario (mismo grupo, asignatura, día y hora)`,
          fromGroup: null, toGroup: null,
          roleName: `${info.role} · ${info.user.name}`, date: todayISO(),
        }]);
      }
      // mge-v27: PASO DE HUÉRFANOS — un bloque cuya maestra ya NO tiene
      // ficha viva en Maestros se RETIRA antes de planificar (con tumba
      // sellada explicit, como el colapso): no cuenta carga, no genera
      // conflictos y el plan se reconstruye SOLO desde las fichas vivas
      // (los huecos que deja el huérfano los vuelve a generar el
      // planificador con la maestra que hoy cubre el grupo).
      const orphanPart = partitionOrphanBlocks(collapse.kept, teachers.map((t) => t.name));
      for (const r of orphanPart.orphans) deleteRow("scheduleEntries", r.id, { explicit: true });
      if (orphanPart.orphans.length > 0) {
        writeHistory([{
          studentName: "Horarios",
          action: `Se retiraron ${orphanPart.orphans.length} bloque(s) de maestras que ya no están: ${orphanPart.orphanNames.join(", ")}`,
          fromGroup: null, toGroup: null,
          roleName: `${info.role} · ${info.user.name}`, date: todayISO(),
        }]);
      }
      const plan = planScheduleGeneration({
        teachers,
        groups: [...groupMap.values()],
        jornada: parseJornada(getSettingsMap()["jornada"]),
        existing: orphanPart.kept,
      });
      for (const e of plan.entries) {
        insertRow("scheduleEntries", {
          grade: e.grade, section: e.section, tanda: e.tanda, weekday: e.weekday,
          startMin: e.startMin, endMin: e.endMin, subject: e.subject,
          teacherName: e.teacherName, room: e.room ?? null, unavailable: 0,
        });
      }
      if (plan.entries.length > 0) {
        writeHistory([{
          studentName: "Horarios",
          action: `Horario organizado automáticamente desde Maestros: ${plan.entries.length} bloque(s) nuevo(s)`,
          fromGroup: null, toGroup: null,
          roleName: `${info.role} · ${info.user.name}`, date: todayISO(),
        }]);
      }
      if (plan.entries.length > 0 || collapse.removed.length > 0 || orphanPart.orphans.length > 0) {
        scheduleSave();
        schedulePush();
      }
      return { created: plan.entries.length, duplicatesRemoved: collapse.removed.length, orphansRemoved: orphanPart.orphans.length, orphanNames: orphanPart.orphanNames, notes: plan.notes };
    },

    // ---------- Calendario ----------
    saveEvent: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Coordinadora"]);
      // P20 (espejo del servidor): la categoría «Sin docencia» marca un
      // día completo sin clases — sin hora, y el cambio queda en el
      // historial; el nombre de la actividad es el motivo.
      const values = {
        title: args.title, date: args.date,
        time: args.category === "Sin docencia" ? null : args.time ?? null,
        category: args.category,
      };
      const roleName = info.role;
      if (args.id) {
        const prev = findRow("calendarEvents", args.id);
        updateRow("calendarEvents", args.id, values);
        if (prev && (prev.category === "Sin docencia" || values.category === "Sin docencia")) {
          writeHistory([{
            studentName: "Calendario académico",
            action: values.category === "Sin docencia"
              ? `Día sin docencia actualizado: «${values.title}» el ${values.date}`
              : `Día sin docencia retirado al editar: «${prev.title}» el ${prev.date} — el día vuelve a ser lectivo`,
            fromGroup: null, toGroup: null, roleName, date: todayISO(),
          }]);
        }
        return { id: args.id };
      }
      const row = insertRow("calendarEvents", values);
      if (values.category === "Sin docencia") {
        writeHistory([{
          studentName: "Calendario académico",
          action: `Día sin docencia marcado: «${values.title}» el ${values.date}`,
          fromGroup: null, toGroup: null, roleName, date: todayISO(),
        }]);
      }
      return { id: row.id };
    },
    deleteEvent: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Coordinadora"]);
      const prev = findRow("calendarEvents", args.id);
      deleteRow("calendarEvents", args.id);
      if (prev && prev.category === "Sin docencia") {
        writeHistory([{
          studentName: "Calendario académico",
          action: `Día sin docencia retirado: «${prev.title}» el ${prev.date} — el día vuelve a ser lectivo`,
          fromGroup: null, toGroup: null,
          roleName: info.role, date: todayISO(),
        }]);
      }
      return ok;
    },
    saveCategory: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Coordinadora"]);
      if (!DB.tables.calendarCategories.some((c) => c.name === args.name)) {
        const row = { name: args.name, updatedAt: nowMs() };
        DB.tables.calendarCategories.push(row);
        dirty.add("calendarCategories:all"); scheduleSave(); schedulePush();
      }
      return ok;
    },
    renameCategory: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Coordinadora"]);
      if (BASE_CATS.includes(args.oldName)) throw new Error("Las categorías base no se renombran.");
      if (BASE_CATS.includes(args.newName)) throw new Error("Ese nombre ya es una categoría base.");
      if (args.oldName === args.newName) return ok;
      const existing = DB.tables.calendarCategories;
      if (existing.some((c) => c.name === args.newName)) throw new Error("Ya existe una categoría con ese nombre.");
      const found = existing.find((c) => c.name === args.oldName);
      if (!found) throw new Error("Esa categoría ya no existe.");
      found.name = args.newName; found.updatedAt = nowMs();
      dirty.add("calendarCategories:all");
      for (const e of DB.tables.calendarEvents) if (e.category === args.oldName) updateRow("calendarEvents", e.id, { category: args.newName });
      scheduleSave(); schedulePush();
      return ok;
    },
    deleteCategory: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Coordinadora"]);
      const i = DB.tables.calendarCategories.findIndex((c) => c.name === args.name);
      if (i !== -1) {
        DB.tables.calendarCategories.splice(i, 1);
        dirty.add("calendarCategories:all"); scheduleSave(); schedulePush();
      }
      return ok;
    },

    // ---------- CRM de Admisión (escribe solo la administradora) ----------
    saveProspect: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const values = {
        childName: args.childName, parentName: args.parentName ?? null, phone: args.phone ?? null,
        gradeInterest: args.gradeInterest ?? null, notes: args.notes ?? null,
      };
      if (args.id) { updateRow("crmProspects", args.id, values); return { id: args.id }; }
      const row = insertRow("crmProspects", { ...values, stage: "Nuevo", status: "activo", reason: null, prevStage: null, createdAt: nowMs() });
      return { id: row.id };
    },
    moveProspect: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const STAGES = ["Nuevo", "Contactado", "Seguimiento", "Entrevista", "Inscrito"];
      const p = findRow("crmProspects", args.id);
      if (!p) throw new Error("Prospecto no encontrado.");
      let update = null;
      if (args.move === "avanzar") {
        const i = STAGES.indexOf(p.stage);
        if (i >= 0 && i < STAGES.length - 1) update = { stage: STAGES[i + 1] };
      } else if (args.move === "retroceder") {
        if (p.status === "no_continua") update = { status: "activo", stage: p.prevStage ?? p.stage, reason: null, prevStage: null };
        else {
          const i = STAGES.indexOf(p.stage);
          if (i > 0) update = { stage: STAGES[i - 1] };
        }
      } else if (args.move === "no_continua") {
        update = { status: "no_continua", reason: args.reason ?? "Cancelado", prevStage: p.stage };
      } else if (args.move === "restaurar") {
        update = { status: "activo", stage: p.prevStage ?? p.stage, reason: null, prevStage: null };
      }
      if (update) updateRow("crmProspects", args.id, update);
      return ok;
    },
    deleteProspect: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      deleteRow("crmProspects", args.id);
      return ok;
    },
    enrollProspect: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const p = findRow("crmProspects", args.id);
      if (!p) throw new Error("Prospecto no encontrado.");
      if (p.status !== "activo" || p.stage !== "Inscrito") {
        throw new Error("Solo un prospecto en la etapa «Inscrito» puede pasar a Estudiantes.");
      }
      const level = ["Pre-Kínder", "Kínder", "Pre-Primero"].includes(args.grade) ? "Inicial" : "Primaria";
      const inserted = insertRow("students", {
        firstNames: args.firstNames, lastNames: args.lastNames, sex: args.sex, level,
        // El pase del CRM crea al estudiante con su tipo natural: «Inscrito»
        // (viene de completar la admisión; el alta manual nace «Nuevo»).
        grade: args.grade, section: args.section, tanda: args.tanda, type: "Inscrito",
        entryDate: args.entryDate, guardianPhone: null, missing: "[]", status: "activo", isExample: 0, createdAt: nowMs(),
      });
      writeHistory([{
        studentName: `${args.firstNames} ${args.lastNames}`, action: "Inscrito",
        fromGroup: null, toGroup: groupLabel({ grade: args.grade, section: args.section, tanda: args.tanda }),
        roleName: info.role, date: args.entryDate,
      }]);
      deleteRow("crmProspects", args.id);
      return { studentId: inserted.id };
    },

    // ---------- Materiales ----------
    saveStudentMaterials: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora", "Maestra"]);
      if (info.role === "Maestra") {
        const own = new Set(ownStudentIds(info.user.id));
        if (!own.has(args.studentId)) throw new Error("Solo puedes editar materiales de tus estudiantes.");
      }
      const values = {
        situation: args.situation,
        items: JSON.stringify(args.situation === "trajo" ? args.items : []),
        date: args.date ?? null,
        amount: args.situation === "pago" ? (args.amount ?? null) : null,
      };
      const existing = DB.tables.studentMaterials.find((m) => m.studentId === args.studentId);
      if (existing) { Object.assign(existing, values); existing.updatedAt = nowMs(); markDirty("studentMaterials", args.studentId); }
      else insertRow("studentMaterials", { studentId: args.studentId, ...values });
      return ok;
    },

    // ---------- Roles y personal ----------
    addStaffTeacher: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const groups = [];
      for (const g of args.grades) for (const td of args.tandas) groups.push(`${g}|${td}`);
      const row = insertRow("teachers", {
        name: args.name, kind: "aula", subjects: JSON.stringify(args.subjects), grades: JSON.stringify(args.grades),
        tandas: JSON.stringify(args.tandas), sections: JSON.stringify(args.sections.length ? args.sections : ["A"]),
        groupsList: JSON.stringify(groups), room: null, userId: null, isExample: 0,
      });
      return { id: row.id };
    },
    addStaffMember: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      if (DB.tables.staffMembers.some((m) => normPersonName(m.name) === normPersonName(args.name))) {
        throw new Error("Esa persona ya está en la lista del personal.");
      }
      if (DB.tables.users.some((u) => normPersonName(u.name) === normPersonName(args.name))) {
        throw new Error("Esa persona ya tiene su cuenta registrada.");
      }
      const row = insertRow("staffMembers", { name: args.name, role: args.role, userId: null, createdAt: nowMs() });
      return { id: row.id };
    },
    updateStaffMember: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      if (DB.tables.staffMembers.some((m) => m.id !== args.id && normPersonName(m.name) === normPersonName(args.name))) {
        throw new Error("Ya hay otra persona del personal con ese nombre.");
      }
      updateRow("staffMembers", args.id, { name: args.name, role: args.role });
      return ok;
    },
    deleteStaffMember: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      deleteRow("staffMembers", args.id);
      return ok;
    },
    dismissLoginAlert: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      // mge-v32: la administradora puede descartar CUALQUIER aviso,
      // también el de una cuenta activa — el descarte borra SOLO la
      // alerta (con todas sus variantes de clave, en este equipo y en
      // la nube) y jamás toca la cuenta. La guarda anterior lo
      // prohibía para cuentas activas y, combinada con la búsqueda
      // por clave cruda del payload (que sí ofrecía la ✕ en la alerta
      // legada «@dirauditoria»), dejaba el aviso imposible de quitar
      // sin borrar la cuenta entera (en vivo, 2026-12-05).
      clearFailedLogin(args.username);
      return ok;
    },
    unlockLogin: async (args) => {
      // Desbloquea un usuario frenado por 5 intentos fallidos (B4): borra
      // su registro de intentos para que pueda entrar de inmediato, sin
      // esperar los 15 minutos. Solo administradora.
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      clearFailedLogin(args.username);
      return ok;
    },

    // ---------- Respaldo (solo administradora, SIN contraseñas) ----------
    exportBackup: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const tables = {};
      // C-4 / formato v2 (consolidación 29-11-2026): el respaldo conserva
      // el `updatedAt` de cada fila (la restauración lo usa para NO
      // re-subir a la nube lo que la nube ya tiene igual) e incluye las
      // APLICACIONES de mensualidad (P17): sin ellas, restaurar perdía el
      // reparto por meses de los pagos adelantados y un mes pagado por
      // adelantado volvía a nacer debiendo. Los entendidos (P3) ya iban.
      const put = (name, rows) => { tables[name] = rows.map((r) => ({ ...r })); };
      put("users", DB.tables.users.map((u) => {
        const { passwordHash, salt, uid, ...rest } = u;
        void passwordHash; void salt; void uid;
        return rest;
      }));
      // El respaldo NUNCA incluye los códigos de recuperación (P2): solo
      // viajan sus huellas entre equipos por «credenciales», jamás en el
      // .json. Los entendidos (P3) sí, como cualquier otro dato.
      for (const t of ["teachers", "students", "attendance", "monthStatus", "payments", "moraPayments", "paymentApplications", "achievements", "scheduleEntries", "grades", "calendarEvents", "calendarCategories", "crmProspects", "studentMaterials", "historyLog", "importRows", "teacherEnrollments", "settings", "staffMembers", "failedLogins", "reminderAcks"]) {
        put(t, DB.tables[t]);
      }
      return { version: 2, exportedAt: nowMs(), tables };
    },
    restoreBackup: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const userRows = args.tables["users"];
      if (userRows) {
        const hasAdmin = userRows.some((r) => {
          try {
            const roles = JSON.parse(typeof r["roles"] === "string" ? r["roles"] : "[]");
            return Array.isArray(roles) && roles.includes("Administradora");
          } catch { return false; }
        });
        if (!hasAdmin) throw new Error("Ese respaldo no trae ninguna cuenta de Administradora; no se restauró nada.");
      }
      let restored = 0;
      if (userRows) {
        // Las cuentas se fusionan SIN tocar contraseñas (el respaldo no las
        // trae): cada cuenta conserva la clave que ya tenga en este equipo;
        // una cuenta que solo exista en el respaldo entra con una clave
        // inutilizable y cambio obligatorio, para ponerle una provisional.
        for (const row of userRows) {
          const { passwordHash, salt, uid, ...safe } = row;
          void passwordHash; void salt; void uid;
          const match = (typeof safe["id"] === "number" ? findRow("users", safe["id"]) : null)
            ?? (typeof safe["username"] === "string" ? DB.tables.users.find((u) => u.username === safe["username"]) : null);
          if (match) {
            const { id, ...fields } = safe;
            void id;
            Object.assign(match, fields); match.updatedAt = nowMs();
          } else if (cloud.mode !== "cloud") {
            const freshSalt = newSalt();
            const unusable = await hashPassword(crypto.randomUUID(), freshSalt);
            insertRow("users", { ...safe, passwordHash: unusable, salt: freshSalt, mustChangePassword: 1 });
          }
          restored += 1;
        }
      }
      // C-4: paymentApplications (P17) y reminderAcks (P3) se restauran
      // como cualquier otra tabla; calendarEvents también (se exportaba
      // pero la restauración lo saltaba: las actividades se perdían).
      const known = ["teachers", "students", "attendance", "monthStatus", "payments", "moraPayments", "paymentApplications", "achievements", "scheduleEntries", "grades", "calendarEvents", "calendarCategories", "crmProspects", "studentMaterials", "historyLog", "importRows", "teacherEnrollments", "settings", "staffMembers", "failedLogins", "reminderAcks"];
      const restoredTables = [];
      for (const name of known) {
        const rows = args.tables[name];
        if (!rows) continue;
        // Restaurar SIN re-subir (consolidación 29-11-2026): el reemplazo
        // es DIRECTO sobre la tabla — sin deleteRow/insertRow, que
        // creaban una tumba por fila vieja y marcaban CADA fila
        // restaurada como pendiente de subida (la auditoría en vivo vio
        // «Sin subir (4535)» drenando a 1–2 por segundo y quemando la
        // cuota gratuita de la nube). Cada fila conserva el `updatedAt`
        // que trae el respaldo: es la marca que permite distinguir lo
        // que la nube ya tiene igual de lo que de verdad cambió.
        if (name === "calendarCategories") {
          DB.tables.calendarCategories = rows.map((r) => ({ name: r.name, updatedAt: r.updatedAt ?? nowMs() }));
        } else {
          DB.tables[name] = rows.map((r) => ({ ...r, updatedAt: r.updatedAt ?? nowMs() }));
          let maxId = 0;
          for (const r of DB.tables[name]) if (typeof r.id === "number" && r.id > maxId) maxId = r.id;
          if (maxId > (DB.seq[name] ?? 0)) DB.seq[name] = maxId;
        }
        restoredTables.push(name);
        restored += rows.length;
      }
      // S-1: las identidades de la restauración salen ESTABLES y
      // ÚNICAS — a cada estudiante/maestra sin uid se le asigna el uid
      // DETERMINISTA de su contenido (el respaldo de 127 no trae uid:
      // dos equipos que restauran el MISMO respaldo acuñan las MISMAS
      // identidades, no una por equipo) y las copias del mismo registro
      // dentro del propio respaldo se colapsan en una sola, con sus
      // datos hijos re-apuntados, antes de reconciliar con la nube.
      for (const t of ["students", "teachers"]) {
        if (!restoredTables.includes(t)) continue;
        for (const r of DB.tables[t]) if (!r.uid) r.uid = naturalUidFor(t, r);
      }
      if (restoredTables.includes("students")) dedupByNaturalKey("students", false);
      if (restoredTables.includes("teachers")) dedupByNaturalKey("teachers", false);
      if (restored === 0) throw new Error("Ese archivo no trae datos del colegio para restaurar.");
      // Reconciliación con la nube: solo entra en la cola de subida lo
      // REALMENTE distinto — la fila restaurada que la nube no tiene, o
      // cuya marca es más nueva que la del documento de la nube. Lo que
      // la nube ya tiene igual (el caso normal: el respaldo se exportó
      // de este mismo sistema) NO se re-sube; lo que la nube tiene más
      // nuevo lo traerá la próxima bajada, como siempre (gana el más
      // reciente). Sin nube activa, la cola queda limpia.
      if (cloud.mode === "cloud" && cloud.fs && cloud.sessionActiva) {
        const hadStamps = Number(args.version ?? 1) >= 2;
        for (const map of CLOUD_MAP) {
          if (!restoredTables.includes(map.table)) continue;
          try {
            let q = cloud.fs.collection(map.col);
            if (map.table === "reminderAcks") {
              const me = cloud.lastUser?.username;
              if (!me) continue;
              q = q.where("username", "==", me);
            }
            const snap = await q.get();
            const cloudDocs = new Map(snap.docs.map((d) => [d.id, d.data()]));
            for (const row of DB.tables[map.table]) {
              const key = map.table === "studentMaterials" ? `studentMaterials:${row.studentId}` : dirtyKeyFor(map.table, row.id);
              const doc = cloudDocs.get(map.docId(row));
              // Lo que la restauración decide subir lleva marca NUEVA:
              // la restauración es la palabra de la administradora y,
              // además, con la marca vieja del respaldo el documento
              // subido quedaba invisible para la bajada incremental de
              // los demás equipos (su marca de agua ya iba por encima).
              if (!doc) { row.updatedAt = nowMs(); dirty.add(key); continue; }
              if (hadStamps) {
                if ((row.updatedAt ?? 0) > (doc.updatedAt ?? 0)) { row.updatedAt = nowMs(); dirty.add(key); }
              } else {
                // Respaldo v1 (sin marcas): se compara el CONTENIDO. Si
                // es el mismo, la fila adopta la marca de la nube y no
                // se re-sube; si difiere, la restauración manda y sube.
                const { updatedAt, grupoKey, tipo, _deleted, ...docFields } = doc;
                void updatedAt; void grupoKey; void tipo; void _deleted;
                if (JSON.stringify(map.fields(row)) === JSON.stringify(docFields)) {
                  row.updatedAt = doc.updatedAt ?? row.updatedAt;
                } else {
                  row.updatedAt = nowMs();
                  dirty.add(key);
                }
              }
            }
          } catch { /* sin red o sin permiso en una colección: esa tabla se reconcilia en la próxima bajada */ }
        }
        if (restoredTables.includes("settings")) {
          try {
            const snap = await cloud.fs.collection("ajustes").doc("general").get();
            const remoteUpdated = snap?.exists ? (snap.data().updatedAt ?? 0) : 0;
            const localUpdated = DB.tables.settings.reduce((m, r) => Math.max(m, r.updatedAt ?? 0), 0);
            if (localUpdated > remoteUpdated) dirty.add("settings:general");
          } catch { /* sin red: no se marca nada */ }
        }
        if (restoredTables.includes("calendarCategories")) {
          try {
            const snap = await cloud.fs.collection("categorias").doc("lista").get();
            const remoteNames = snap?.exists ? (snap.data().names ?? []) : [];
            const localNames = DB.tables.calendarCategories.map((c) => c.name);
            if (JSON.stringify([...localNames].sort()) !== JSON.stringify([...remoteNames].sort())) dirty.add("calendarCategories:all");
          } catch { /* sin red: no se marca nada */ }
        }
      }
      const isV1 = args.version == null || Number(args.version) < 2 || !args.tables["paymentApplications"];
      scheduleSave(); schedulePush();
      return {
        ok: true,
        warning: isV1
          ? "Este respaldo es de la versión anterior: no trae el reparto por meses de los pagos adelantados (P17), así que esos meses pueden verse como si faltara aplicar el pago. Todo lo demás se restauró."
          : null,
      };
    },

    // ---------- Historial: eliminar asientos (mge-v26) ----------
    // Espejo del servidor: los seleccionados o TODOS, en UNA sola
    // acción por lote (Administradora/Directora). Cada asiento cae con
    // su tumba sellada (borrado expreso) y la constancia se escribe
    // DESPUÉS, así que el asiento nuevo jamás se borra en su propio
    // lote ni puede venir seleccionado en él.
    deleteHistoryEntries: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      let targets;
      if (args.all) {
        targets = [...DB.tables.historyLog];
      } else {
        const ids = new Set(Array.isArray(args.ids) ? args.ids : []);
        targets = DB.tables.historyLog.filter((h) => ids.has(h.id));
      }
      for (const h of targets) deleteRow("historyLog", h.id, { explicit: true });
      if (targets.length > 0) {
        writeHistory([{
          studentName: "Historial",
          action: `Se eliminaron ${targets.length} asientos del historial`,
          fromGroup: null, toGroup: null,
          roleName: `${info.role} · ${info.user.name}`,
          date: todayISO(),
        }]);
      }
      return { deleted: targets.length };
    },

    // ---------- Vaciado de fin de año (mge-v20, SOLO Administradora) ----------
    // Deja el colegio en blanco OPERATIVO para el próximo año: fuera
    // estudiantes, cobros, asistencia, horarios, calendario, CRM,
    // materiales, importación, conteos, entendidos y el historial —
    // pero las CUENTAS, las fichas de maestras y el personal quedan
    // intactos, y de settings solo caen «jornada» y
    // «movement_overrides» (cuota, mora, listas, año escolar,
    // price_history, cobros_start y example_mode se conservan).
    wipeSchoolData: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      // El orden importa: las hijas cuyo docId de nube se nombra con
      // el uid de su estudiante (asistencia, cobros por mes,
      // materiales) se borran ANTES que los estudiantes — si el
      // estudiante ya no está, su tumba saldría con un docId
      // equivocado y el documento real quedaría vivo en la nube.
      const WIPE_TABLES = ["attendance", "monthStatus", "studentMaterials", "payments", "paymentApplications", "moraPayments", "achievements", "scheduleEntries", "calendarEvents", "calendarCategories", "crmProspects", "historyLog", "importRows", "teacherEnrollments", "reminderAcks", "students"];
      const wipeSet = new Set(WIPE_TABLES);
      // (a) Primero se purga la cola local de todo lo pendiente de las
      // tablas operativas: ese trabajo ya no existe y no debe subir
      // como fantasma tras el vaciado.
      for (const key of [...dirty]) {
        if (key === "calendarCategories:all" || key === "studentMaterials:all") { dirty.delete(key); continue; }
        const table = key.startsWith("del:") ? key.split(":")[1] : key.slice(0, key.indexOf(":"));
        if (wipeSet.has(table)) dirty.delete(key);
      }
      // (b) Borrado por el camino normal del motor: cada fila conocida
      // por la nube genera su tumba «del:» (prioridad máxima y por
      // lotes, v19) y las puramente locales desaparecen sin pendientes.
      for (const table of WIPE_TABLES) {
        if (table === "calendarCategories") continue; // sin id: va por su clave colectiva
        if (table === "studentMaterials") {
          for (const r of [...DB.tables.studentMaterials]) deleteRow("studentMaterials", r.studentId, { explicit: true });
          continue;
        }
        // mge-v22: el vaciado es EL acto expreso por excelencia —
        // todas sus tumbas salen selladas.
        for (const r of [...DB.tables[table]]) deleteRow(table, r.id, { explicit: true });
      }
      DB.tables.calendarCategories = [];
      dirty.add("calendarCategories:all");
      // (c) De settings solo caen la jornada y los overrides.
      deleteSetting("jornada");
      deleteSetting("movement_overrides");
      // (e) UN solo asiento en el historial, como los demás del motor.
      writeHistory([{
        studentName: "Colegio",
        action: `Vaciado de fin de año hecho por ${info.user.name}`,
        fromGroup: null, toGroup: null,
        roleName: `${info.role} · ${info.user.name}`,
        date: todayISO(),
      }]);
      scheduleSave(); schedulePush();
      return ok;
    },
  };

  // ------------------------------------------------------------------ capa Firebase (modo nube)
  // Sin credenciales en firebase-config.js → modo local (todo en el equipo).
  // Con credenciales → Firebase Auth guarda las contraseñas y Firestore
  // sincroniza los datos con Last-Write-Wins. El SDK se carga desde el CDN
  // oficial de Firebase (gratis); si no hay red al abrir, la app trabaja en
  // local y la nube entra en la próxima apertura con conexión.
  const cloud = {
    mode: "local",
    fb: null, auth: null, fs: null,
    sessionUid: null,       // uid de Firebase Auth de la sesión del equipo
    sessionActiva: false,   // la cuenta está aprobada (puede sincronizar)
    // mge-v34: «activa» solo con identidad PROBADA (ficha vigente,
    // marcador si es la fundadora y una escritura aceptada por la
    // nube). verifiedUid es la identidad que pasó la sonda;
    // activationCause guarda en llano por qué NO está activa.
    verifiedUid: null,
    activationCause: null,
    lastUser: null,         // última cuenta que entró (para resincronizar)
    lastRole: null,
    unsubs: [],
    pushing: false,
    pushTimer: null,
    ready: null,
    // P22: estado REAL de la sincronización, visible en la app (getData):
    // cuántos cambios esperan subir y el último error de subida. Nada se
    // guarda «en silencio» como si estuviera sincronizado.
    lastPushError: null,
    lastPushAt: 0,
    lastPullAt: 0,
    // v28 (D1): último error de BAJADA (antes un fallo al bajar los
    // perfiles se tragaba en silencio y las solicitudes «no existían»).
    lastPullError: null,
    resumePromise: null,
    // v29: resultado estructurado de la última reanudación de la
    // sesión de nube ({ ok, reason, code, at }): el restablecimiento
    // y el diagnóstico lo leen para decir la causa REAL, no un
    // genérico «revisa tu conexión».
    lastResume: null,
  };
  // Lo que la interfaz muestra del estado de la nube en este equipo.
  function cloudSyncInfo() {
    // mge-v34: activa SOLO si la identidad viva es la que pasó la
    // sonda de escritura. Si el hueco de Auth se vació o cambió tras
    // activarse, el Diagnóstico dice NO activa en el acto — jamás la
    // falsa «activa ✅» del incidente (la nube rechazaba todo).
    const au = cloud.auth?.currentUser;
    const effectiveActive = cloud.mode === "cloud" && cloud.sessionActiva
      && !!au && !au.isAnonymous && cloud.verifiedUid === au.uid;
    const cause = effectiveActive ? null
      : (cloud.activationCause?.message
        ?? DB?.bridgeDiag?.message
        ?? (cloud.sessionActiva && !au
          ? "Este equipo no tiene sesión de Firebase Auth (venció o se cerró): la sincronización está apagada hasta volver a entrar."
          : null));
    return {
      // mge-v36 (P7): versión visible en el Diagnóstico.
      appVersion: APP_VERSION,
      configured: cloudConfigured(),
      mode: cloud.mode,
      active: effectiveActive,
      pending: dirty.size,
      // mge-v34: el cambio sin subir atascado siempre lleva su causa
      // visible (puente que no cruzó, identidad sin derechos…), nunca
      // un «Sin subir (1)» mudo para siempre.
      // mge-v36 (evidencia real 2026-12-10: «Sin subir (1)» con
      // sesión activa y sin causa): el pendiente SIEMPRE lleva su
      // causa, también con la sesión activa — último error de
      // subida, causa del puente, o el aviso de reintento — y la
      // lista de qué cambios son, para el Diagnóstico.
      pendingReason: dirty.size > 0
        ? (!effectiveActive
          ? (DB?.bridgeDiag?.message ?? cause
            ?? "La sesión de nube no está activa en este equipo: los cambios quedan guardados aquí y se subirán al reconectar.")
          : (cloud.lastPushError
            ?? "La sesión está activa y la subida se reintenta sola cada pocos segundos; si el número no baja, toca «Reintentar la sincronización ahora» y revisa el registro de fallos."))
        : null,
      pendingList: [...dirty].slice(0, 20),
      lastError: cloud.lastPushError,
      // v29 (MANDATO 1): el diagnóstico REAL de este equipo — últimos
      // fallos de nube con su código verdadero, la cuarentena con el
      // error de cada escritura y el estado de la sesión de nube
      // (activa, sin nube por canje/local, o con la contraseña de la
      // nube divergida). Lo lee «Diagnóstico de sincronización».
      diag: Array.isArray(DB?.syncDiag) ? DB.syncDiag.slice(-30) : [],
      quarantineList: DB?.quarantined ? Object.entries(DB.quarantined).map(([key, q]) => ({
        key, code: q.code ?? "desconocido", error: q.error ?? "", at: q.at ?? 0,
        fails: q.fails ?? 0, collection: q.collection ?? "", docId: q.docId ?? "",
      })) : [],
      auth: {
        activa: effectiveActive,
        // mge-v34: identidad probada con escritura aceptada y, si no,
        // la causa en llano para el Diagnóstico.
        verified: effectiveActive,
        cause,
        diverged: DB?.authDiag?.diverged === true,
        divergedCode: DB?.authDiag?.code ?? null,
        resumeReason: cloud.lastResume?.reason ?? null,
        resumeCode: cloud.lastResume?.code ?? null,
      },
      // v28 (D1): escrituras en cuarentena en este equipo (rechazadas
      // de forma permanente por la nube): NO cuentan como pendientes
      // (no bloquean la cola ni las bajadas) y la interfaz lo muestra.
      quarantined: DB?.quarantined ? Object.keys(DB.quarantined).length : 0,
      pullError: cloud.lastPullError,
      // S-5: cuántas claves traía la cola al cargar y cuántas quedaron
      // tras el auto-saneo (el trabajo real); null si aún no se cargó.
      queueSanitized: queueSanitizeReport,
      // mge-v18: copias colapsadas por la limpieza de arranque diferida
      // (null mientras no corre; la entrada nunca la espera).
      bootCleanup: bootCleanupReport,
      // mge-v21: registros huérfanos retirados por la pasada de
      // limpieza (null mientras no corre).
      orphanSweep: orphanSweepReport,
      // mge-v22: EL BLINDAJE — borrados que este equipo se negó a
      // ejecutar o a propagar contra estudiantes/maestras que no son
      // de ejemplo, con las últimas anotaciones del registro.
      shield: { ...shieldReport, log: Array.isArray(DB?.shieldLog) ? DB.shieldLog.slice(-5) : [] },
    };
  }
  function cloudConfigured() {
    const c = window.MGE_FIREBASE_CONFIG;
    return !!(c && typeof c.apiKey === "string" && c.apiKey.trim() !== "" && typeof c.projectId === "string" && c.projectId.trim() !== "");
  }
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      // ARREGLO ARRANQUE (mge-v11): una conexión TRABADA (ni carga ni
      // error) dejaba esta promesa pendiente para siempre, y con ella
      // `cloud.ready`: TODAS las acciones de la app esperaban sin fin y
      // la pantalla se quedaba en «Cargando…». Con tiempo límite, el
      // arranque cae al modo local seguro, como estaba diseñado.
      const timer = setTimeout(() => reject(new Error("cdn-timeout")), 12000);
      s.src = src;
      s.onload = () => { clearTimeout(timer); resolve(); };
      s.onerror = () => { clearTimeout(timer); reject(new Error("cdn")); };
      document.head.appendChild(s);
    });
  }
  async function initCloud() {
    if (!cloudConfigured()) { cloud.mode = "local"; return; }
    try {
      const v = "10.12.5";
      await loadScript(`https://www.gstatic.com/firebasejs/${v}/firebase-app-compat.js`);
      await loadScript(`https://www.gstatic.com/firebasejs/${v}/firebase-auth-compat.js`);
      await loadScript(`https://www.gstatic.com/firebasejs/${v}/firebase-firestore-compat.js`);
      const fb = window.firebase;
      if (!fb) throw new Error("sin sdk");
      fb.initializeApp(window.MGE_FIREBASE_CONFIG);
      cloud.fb = fb;
      cloud.auth = fb.auth();
      cloud.fs = fb.firestore();
      // ARREGLO ARRANQUE (mge-v11): enablePersistence puede quedarse
      // pendiente sin resolver ni rechazar (varias pestañas/ventanas de
      // la app abierta): se le pone tiempo límite y el arranque sigue
      // sin persistencia antes que quedarse colgado.
      try {
        const p = cloud.fs.enablePersistence({ synchronizeTabs: true });
        p.catch(() => { /* otra pestaña o no soportado */ });
        await Promise.race([p, new Promise((r) => setTimeout(r, 3000))]);
      } catch { /* otra pestaña o no soportado */ }
      cloud.mode = "cloud";
    } catch {
      cloud.mode = "local"; // sin red para el SDK: respaldo local, como estaba diseñado
    }
  }
  cloud.ready = initCloud();
  const emailFor = (username) => `${username}@${(window.MGE_FIREBASE_CONFIG?.authDomain || "mge.local")}`;
  // v30: correo GEMELO de la re-fundación — se deriva del usuario Y
  // de la contraseña nueva (un tramo de su huella), para que cualquier
  // equipo lo recalcule al entrar sin guardar estado, y para que cada
  // contraseña tenga SU gemela: un intento de puente cortado a mitad
  // con una clave jamás bloquea el siguiente intento con otra clave.
  const refoundEmailFor = async (username, secret, variant = 0, anchorUid = null) => {
    // mge-v34: variantes acotadas de la gemela. La variante 0 es la de
    // siempre; si esa cuenta ya existe con OTRA contraseña de Auth
    // (nació con una clave y rotó en sesión activa, o un intento a
    // medias la dejó así), el puente prueba la siguiente variante y
    // crea una gemela fresca en vez de morir con [cuenta-gemela] —
    // esa fue la firma del teléfono el 2026-12-10 (10:08).
    // mge-v35: las variantes 0–3 conservan su semilla legada; las
    // 4–7 son una derivación NUEVA anclada a la identidad anterior
    // (el marcador del que se sale): en la PC real las cuatro
    // legadas ya existían envenenadas — una era la propia gemela
    // anterior con la ficha dañada y el puente moría con «la cuenta
    // nueva no quedó distinta de la anterior» (2026-12-10 11:29).
    const seed = variant >= 4
      ? `refundacion-v35|${username}|${secret}|${anchorUid ?? ""}${variant > 4 ? `|v${variant}` : ""}`
      : variant > 0 ? `refundacion|${username}|${secret}|v${variant}` : `refundacion|${username}|${secret}`;
    const tag = (await sha256Hex(seed)).slice(0, 10);
    return `${username}.f${tag}@${(window.MGE_FIREBASE_CONFIG?.authDomain || "mge.local")}`;
  };

  // ----- perfiles (colección «usuarios») ↔ espejo local de cuentas -----
  function profileToLocalUser(uid, data) {
    let row = DB.tables.users.find((u) => u.uid === uid);
    // mge-v33 (todas las cuentas): tras el puente gemelo la misma
    // cuenta vive bajo un uid nuevo — el espejo local se ADOPTA por
    // usuario (la ficha nueva declara su uid anterior), no se duplica
    // la cuenta en este equipo con la ficha vieja.
    if (!row && data.username) {
      const cand = DB.tables.users.find((u) => u.username === data.username);
      if (cand && (data.previousUid === cand.uid || (data.updatedAt ?? 0) >= (cand.updatedAt ?? 0))) row = cand;
    }
    const fields = {
      uid, username: data.username, name: data.nombre,
      roles: JSON.stringify(data.roles ?? []),
      status: data.estado ?? "pendiente",
      teacherPick: data.teacherPick ?? null,
      // mge-v27 (sin bucles): si ESTE equipo ya resolvió el cambio
      // forzado DESPUÉS de la última escritura del perfil (su fila es
      // más reciente que el perfil), una bajada vieja del perfil no
      // puede resucitar el «debe cambiar su contraseña»: gana el
      // cambio más reciente, como en todo lo demás.
      mustChangePassword: row && row.mustChangePassword !== 1 && (row.updatedAt ?? 0) > (data.updatedAt ?? 0)
        ? 0
        : (data.mustChangePassword ? 1 : 0),
      createdAt: data.createdAt ?? nowMs(),
      passwordHash: row?.passwordHash ?? "", salt: row?.salt ?? "",
    };
    if (row) { Object.assign(row, fields); row.updatedAt = data.updatedAt ?? row.updatedAt ?? nowMs(); }
    else { row = insertRow("users", { ...fields, updatedAt: data.updatedAt ?? nowMs() }); dirty.delete(`users:${row.id}`); }
    // mge-v34: jamás dos espejos de la misma cuenta en este equipo.
    row = fuseLocalUserDuplicates(data.username, row.id) ?? row;
    scheduleSave();
    return row;
  }
  async function fetchProfile(uid) {
    const snap = await withWriteTimeout(cloud.fs.collection("usuarios").doc(uid).get(), 15000);
    if (!snap.exists) return null;
    return { uid, data: snap.data() };
  }
  async function writeProfile(uid, fields) {
    await withWriteTimeout(cloud.fs.collection("usuarios").doc(uid).set(fields, { merge: true }), 15000);
  }
  async function listProfiles() {
    const snap = await withWriteTimeout(cloud.fs.collection("usuarios").get(), 15000);
    return snap.docs.map((d) => ({ uid: d.id, data: d.data() }));
  }
  // mge-v34: una sola fila local por cuenta. Un espejo duplicado viejo
  // (uid y huella anteriores) resucitaba la contraseña anterior en un
  // equipo ya usado tras el rescate: al adoptar la identidad vigente
  // se fusionan los duplicados y la fila vieja desaparece.
  function fuseLocalUserDuplicates(username, keepId = null) {
    const rows = DB.tables.users.filter((u) => u.username === username);
    if (rows.length < 2) return rows[0] ?? null;
    const kept = (keepId != null ? rows.find((u) => u.id === keepId) : null)
      ?? [...rows].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id - b.id)[0];
    for (const other of rows) {
      if (other.id === kept.id) continue;
      // mge-v36: la huella local de este equipo no se pierde al
      // fusionar con una fila espejo bajada de la nube (sin huella):
      // sin ella, el equipo divergido ni siquiera entra en local.
      if (!kept.passwordHash && other.passwordHash) {
        kept.passwordHash = other.passwordHash;
        kept.salt = other.salt;
      }
      for (const s of DB.tables.sessions) if (s.userId === other.id) s.userId = kept.id;
      const keptCodes = DB.tables.recoveryCodes.some((c) => c.userId === kept.id);
      for (const c of DB.tables.recoveryCodes) {
        if (c.userId === other.id && !keptCodes) c.userId = kept.id;
      }
      DB.tables.recoveryCodes = DB.tables.recoveryCodes.filter((c) => c.userId !== other.id);
      for (const t of DB.tables.teachers) if (t.userId === other.id && !kept.teacherId) t.userId = kept.id;
      for (const m of DB.tables.staffMembers) if (m.userId === other.id) m.userId = kept.id;
      DB.tables.users.splice(DB.tables.users.indexOf(other), 1);
    }
    scheduleSave();
    return kept;
  }
  // mge-v34: «activa ✅» solo con identidad PROBADA. La bandera local
  // no basta: la ficha vigente debe ser de esta cuenta, estar activa,
  // tener el rol de la sesión, el marcador debe apuntar a esta
  // identidad si es la fundadora, y una escritura inocua debe ser
  // ACEPTADA por la nube (sonda). Si algo falla, la causa queda en
  // llano para el Diagnóstico y la sesión NO se dice activa.
  async function verifyCloudIdentity(candidate, role) {
    const fail = (reason, code, message) => ({ ok: false, reason, code, message });
    if (cloud.mode !== "cloud" || !cloud.fs || !cloud.auth) {
      return fail("sin-modo-nube", "sin-modo-nube", "Este equipo no tiene la nube configurada: la sesión es solo local.");
    }
    const au = cloud.auth.currentUser;
    if (!au) return fail("sin-usuario-en-firebase-auth", "sin-usuario-en-firebase-auth",
      "Este equipo no tiene sesión de Firebase Auth (venció o se cerró): la sincronización está apagada hasta volver a entrar.");
    if (au.isAnonymous) return fail("sesion-anonima", "sesion-anonima",
      "El hueco de acceso lo ocupa una firma temporal, no tu cuenta: la sincronización está apagada hasta volver a entrar.");
    if (candidate?.uid && au.uid !== candidate.uid) return fail("firebase-auth-es-de-otra-cuenta", "firebase-auth-es-de-otra-cuenta",
      "La sesión de Firebase Auth de este equipo es de otra identidad: la sincronización está apagada hasta volver a entrar con tu cuenta.");
    let prof = null;
    try { prof = await fetchProfile(au.uid); }
    catch (e) { return fail("error-al-leer-la-ficha", errCode(e), `No se pudo comprobar tu ficha en la nube: ${errText(e)}`); }
    if (!prof) return fail("la-cuenta-ya-no-existe-en-la-nube", "la-cuenta-ya-no-existe-en-la-nube",
      "Esta identidad ya no tiene ficha en la nube (la cuenta se movió a otra identidad): la sincronización está apagada.");
    if (candidate?.username && prof.data.username !== candidate.username) return fail("ficha-de-otra-cuenta", "ficha-de-otra-cuenta",
      "La ficha de la nube de esta identidad es de otra cuenta: la sincronización está apagada.");
    if (prof.data.estado !== "activa") return fail("cuenta-pendiente", "cuenta-pendiente",
      "Tu cuenta aún no está aprobada en la nube: la sincronización está apagada.");
    const roles = Array.isArray(prof.data.roles) ? prof.data.roles : [];
    if (role && !roles.includes(role)) return fail("identidad-sin-derechos", "identidad-sin-derechos",
      `La ficha de la nube de esta identidad no tiene el rol ${role}: la nube rechaza sus escrituras y la sincronización está apagada.`);
    if (roles.includes("Administradora")) {
      let marker;
      try {
        const f = await withWriteTimeout(cloud.fs.collection("ajustes").doc("fundacion").get(), 15000);
        marker = f.exists ? (f.data().uid ?? null) : null;
      } catch (e) {
        return fail("no-se-pudo-comprobar-el-marcador", errCode(e),
          `No se pudo comprobar el marcador de fundación en la nube: ${errText(e)}`);
      }
      if (marker === null) {
        // Autocuración conocida: sin marcador, la fundadora lo crea.
        try {
          await withWriteTimeout(cloud.fs.collection("ajustes").doc("fundacion").set({ uid: au.uid, createdAt: nowMs() }), 15000);
        } catch (e) {
          return fail("identidad-sin-derechos", errCode(e),
            `La nube rechazó crear el marcador de fundación con esta identidad: ${errText(e)}`);
        }
      } else if (marker !== au.uid) {
        return fail("marcador-en-otra-identidad", "marcador-en-otra-identidad",
          "Este equipo quedó divergido: la fundación de la nube vive en otra identidad (otro equipo ya se re-fundó). La sincronización está apagada hasta reconectar con el procedimiento de rescate.");
      }
    }
    // Identidad ya probada en este equipo y sin cambios desde
    // entonces (misma ficha, mismo marcador): la sonda no se repite
    // en cada reanudación — una ronda sin ediciones escribe CERO.
    const lastV = DB?.lastVerifiedCloud;
    if (lastV && lastV.uid === au.uid && lastV.username === prof.data.username
      && (lastV.profileUpdatedAt ?? null) === (prof.data.updatedAt ?? null)
      && JSON.stringify(lastV.roles ?? []) === JSON.stringify(roles)) {
      return { ok: true, uid: au.uid, profile: prof, roles, profileUpdatedAt: prof.data.updatedAt ?? null };
    }
    // Sonda de escritura aceptada: sin esto, jamás «activa».
    const probeAt = nowMs();
    try {
      if (roles.includes("Administradora")) {
        await withWriteTimeout(cloud.fs.collection("credenciales").doc(prof.data.username)
          .set({ updatedAt: probeAt }, { merge: true }), 10000);
      } else {
        await withWriteTimeout(cloud.fs.collection("usuarios").doc(au.uid)
          .set({ updatedAt: probeAt }, { merge: true }), 10000);
      }
    } catch (e) {
      return fail("identidad-sin-derechos", errCode(e),
        `La nube rechazó la escritura de prueba de esta identidad (${errCode(e)}): no tiene derechos de sincronización.`);
    }
    return {
      ok: true, uid: au.uid, profile: prof, roles,
      profileUpdatedAt: roles.includes("Administradora") ? (prof.data.updatedAt ?? null) : probeAt,
    };
  }
  async function activateCloudSession(localUser, role) {
    const v = await verifyCloudIdentity(
      { username: localUser?.username, uid: localUser?.uid ?? cloud.auth?.currentUser?.uid }, role);
    if (v.ok) {
      cloud.sessionUid = v.uid;
      cloud.sessionActiva = true;
      cloud.verifiedUid = v.uid;
      cloud.activationCause = null;
      cloud.lastResume = { ok: true, at: nowMs() };
      DB.lastVerifiedCloud = {
        username: localUser?.username, uid: v.uid, at: nowMs(),
        profileUpdatedAt: v.profileUpdatedAt ?? null, roles: v.roles ?? [],
      };
      if (DB.bridgeDiag && DB.bridgeDiag.username === localUser?.username) delete DB.bridgeDiag;
      scheduleSave();
    } else {
      cloud.sessionActiva = false;
      cloud.verifiedUid = null;
      cloud.activationCause = v;
      cloud.lastResume = { ok: false, reason: v.reason, code: v.code, at: nowMs() };
      noteSyncDiag({ via: "activacion", collection: "usuarios", docId: cloud.auth?.currentUser?.uid ?? "", code: v.code, message: v.message });
    }
    return v;
  }
  // mge-v34: revocación de canjes «app» obsoletos. La contraseña
  // anterior de una cuenta rescatada seguía entrando por su canje
  // «app» viejo (nadie conoce la clave anterior para calcular su
  // dirección y borrarlo al cambiarla). La administradora sí puede
  // LISTAR los canjes: conserva el vigente de cada cuenta (uid de su
  // ficha actual, el más reciente) y borra los demás «app».
  async function cleanupStaleAppCanjes() {
    if (cloud.mode !== "cloud" || !cloud.fs || !cloud.sessionActiva) return;
    try {
      const profiles = await listProfiles();
      const uidByUsername = new Map(profiles.map((p) => [p.data.username, p.uid]));
      const snap = await withWriteTimeout(cloud.fs.collection("canjes").get(), 15000);
      const byUser = new Map();
      const provByUser = new Map();
      for (const d of snap.docs) {
        const c = d.data();
        if (!c.username) continue;
        // mge-v36: una provisional vieja sin quemar seguía entrando
        // aunque la administradora hubiera puesto otra: se conserva
        // solo la más reciente por cuenta.
        if (c.kind === "prov") {
          if (!provByUser.has(c.username)) provByUser.set(c.username, []);
          provByUser.get(c.username).push({ id: d.id, ...c });
          continue;
        }
        if (c.kind !== "app") continue;
        if (!byUser.has(c.username)) byUser.set(c.username, []);
        byUser.get(c.username).push({ id: d.id, ...c });
      }
      for (const [, list] of provByUser) {
        const sorted = [...list].sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));
        for (const c of sorted.slice(1)) {
          try { await withWriteTimeout(cloud.fs.collection("canjes").doc(c.id).delete(), 10000); } catch { /* la próxima pasada */ }
        }
      }
      // mge-v36: juegos sombra de códigos. SOLO cuando el juego
      // vigente ya es uno sellado (setId) y confirmado en el espejo
      // —generar un juego nuevo anula el anterior completo, como
      // promete la pantalla— se retiran los canjes «rec» que no
      // pertenecen a ese juego. Antes de eso no se toca ninguno: el
      // papel vigente de la dueña jamás se invalida por limpieza.
      try {
        const adminProfile = profiles.find((pr) => (pr.data.roles ?? []).includes("Administradora"));
        if (adminProfile?.data.username) {
          const csnap = await withWriteTimeout(cloud.fs.collection("credenciales")
            .doc(adminProfile.data.username).get(), 15000);
          const cdata = csnap?.exists ? csnap.data() : null;
          const currentIds = new Set((Array.isArray(cdata?.recovery) ? cdata.recovery : [])
            .map((e) => e.canjeId).filter(Boolean));
          if (cdata?.recoverySetId && currentIds.size > 0) {
            for (const d of snap.docs) {
              const c = d.data();
              if (c.kind === "rec" && c.username === adminProfile.data.username && !currentIds.has(d.id)) {
                try { await withWriteTimeout(cloud.fs.collection("canjes").doc(d.id).delete(), 10000); } catch { /* la próxima pasada */ }
              }
            }
          }
        }
      } catch { /* sin espejo confirmado: no se retira ningún código */ }
      for (const [username, list] of byUser) {
        const currentUid = uidByUsername.get(username);
        const sorted = [...list].sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));
        const keep = sorted.find((c) => currentUid && c.uid === currentUid) ?? null;
        for (const c of list) {
          if (keep && c.id === keep.id) continue;
          try { await withWriteTimeout(cloud.fs.collection("canjes").doc(c.id).delete(), 10000); } catch { /* la próxima pasada */ }
        }
      }
    } catch { /* sin red o sin permiso: la validación al entrar sigue cerrando la clave vieja */ }
  }
  // mge-v36 (P5, estabilización gradual): al entrar en sesión activa
  // probada, el canje «app» de la contraseña vigente queda creado/
  // sellado con procedencia y el correo Auth vigente. Así, si mañana
  // esa cuenta necesita el puente, su prueba ya es verificable con
  // las reglas v36 sin pedir provisional. Una cuenta por vez, al
  // entrar; nada de migración masiva. Mejor esfuerzo: un fallo aquí
  // jamás bloquea la entrada.
  async function ensureAppCanjeStamped(user, password) {
    try {
      if (cloud.mode !== "cloud" || !cloud.fs || !user?.uid || !password) return;
      const au = cloud.auth?.currentUser;
      if (!au || au.isAnonymous || au.uid !== user.uid) return;
      if (!cloud.sessionActiva || cloud.verifiedUid !== au.uid) return;
      await createCanje("app", user.username, user, password, au.email ?? null);
    } catch { /* la próxima entrada lo reintenta */ }
  }
  // Alcance de una maestra para las reglas de la nube (P5/P6): sus grupos
  // (todos, para acotar estudiantes/asistencia), SOLO los de TITULAR
  // (para el historial de movimientos) y sus asignaturas (para
  // Calificaciones). Interfaz, código y reglas dicen lo mismo.
  function profileScopeFields(teacherRec) {
    if (!teacherRec) return { grupos: [], asignaturas: [], gruposTitular: [] };
    return {
      grupos: gruposForProfile(teacherRec),
      asignaturas: parseArr(teacherRec.subjects),
      gruposTitular: teacherRec.kind === "aula" ? gruposForProfile(teacherRec) : [],
    };
  }
  cloud.syncTeacherProfileGrupos = async (teacherId) => {
    if (cloud.mode !== "cloud" || !cloud.sessionActiva) return;
    const t = findRow("teachers", teacherId);
    if (!t?.userId) return;
    const user = findRow("users", t.userId);
    if (!user?.uid) return;
    try { await writeProfile(user.uid, { ...profileScopeFields(t), updatedAt: nowMs() }); } catch { /* la nube se reintenta luego */ }
  };
  // Alertas de intentos fallidos en la nube (colección «alertas»): la
  // administradora las ve aunque el intento haya sido en otro equipo.
  //
  // v30 (E2, evidencia en vivo 2026-12-05 10:44): la escritura de la
  // alerta corría en el estado de sesión REAL de un intento fallido —
  // a veces con el hueco de Auth VACÍO (la v29 cerraba la anónima
  // temporal del canje ANTES de registrar el fallo, y las reglas
  // niegan TODA lectura/escritura de «alertas» a un no-firmado:
  // permission-denied garantizado, aunque la regla de la colección es
  // generosa con cualquier firmado). Ahora la alerta se asegura su
  // propia firma con withSignedSlot (anónimo solo si el hueco está
  // vacío, y se cierra al terminar: MANDATO 3) y las escrituras se
  // ENCADENAN una tras otra, para que la regla monótona «exactamente
  // +1» nunca se pise a sí misma con dos fallos casi simultáneos. Un
  // fallo de la alerta JAMÁS bloquea ni ensucia el flujo de entrada:
  // queda anotado una vez en el diagnóstico y la entrada sigue.
  let alertChain = Promise.resolve();
  function enqueueAlertWrite(fn) {
    alertChain = alertChain.then(fn, fn);
    return alertChain;
  }
  cloud.recordAlert = (username, accountExists) => {
    const docId = normUsername(username);
    return enqueueAlertWrite(async () => {
      try {
        await withSignedSlot(async () => {
          const ref = cloud.fs.collection("alertas").doc(docId);
          const snap = await ref.get();
          const prev = snap.exists ? snap.data() : null;
          await ref.set({
            username: docId, accountExists: !!accountExists,
            attempts: (prev?.attempts ?? 0) + 1, lastAt: nowMs(), updatedAt: nowMs(),
          }, { merge: true });
        });
      } catch (e) { noteSyncDiag({ via: "alertas", collection: "alertas", docId, code: errCode(e), message: e?.message ?? "" }); }
    });
  };
  cloud.clearAlert = async (username, extraIds = []) => {
    // v30: borrar la alerta de la nube exige, por las reglas, la
    // sesión REAL de la propia persona (o la de la administradora).
    // En una sesión «sin nube» ese borrado es imposible POR DISEÑO y
    // NO es un fallo: la fila local ya se limpió (es la que manda en
    // el bloqueo y en el panel de este equipo) y la copia de la nube
    // se borra en cuanto la persona entra con su sesión real. Sin
    // ruido en el diagnóstico por algo esperado.
    if (!cloud.sessionActiva) return;
    // mge-v32: se borran TODOS los documentos del usuario — el
    // normalizado y los LEGADOS que clearFailedLogin haya visto
    // (docId crudo con «@» o mayúsculas): borrar solo el normalizado
    // dejaba el legado vivo y la siguiente bajada resucitaba la
    // alerta en el panel. Las escrituras van ENCADENADAS con las de
    // recordAlert (la misma cadena), y solo el fallo del documento
    // canónico se anota en el diagnóstico: el legado es limpieza a
    // mejor esfuerzo (las reglas solo dejan borrarlo a la
    // administradora o a la propia persona con su docId exacto; si
    // este equipo no puede, la tumba local lo mantiene oculto y la
    // bajada de la administradora lo retira al pasar).
    const key = normUsername(username);
    const ids = new Set([key, `@${key}`, ...extraIds.map((x) => String(x))]);
    return enqueueAlertWrite(async () => {
      for (const id of ids) {
        try { await cloud.fs.collection("alertas").doc(id).delete(); }
        catch (e) { if (id === key) noteSyncDiag({ via: "alertas", collection: "alertas", docId: key, code: errCode(e), message: e?.message ?? "" }); }
      }
    });
  };
  async function pullAlerts() {
    // B4 (auditoría 2026-11-30, A-3): las alertas de la nube alimentan
    // SOLO la visualización en «Roles y personal» — viven en
    // DB.cloudAlerts, jamás en la tabla failedLogins que BLOQUEA. El
    // bloqueo de 15 minutos cuenta únicamente los intentos hechos en
    // ESTE equipo; que entre dos equipos se junten 5 intentos ya no
    // bloquea a la administradora en el suyo. Y al no tocar la tabla
    // local, desaparece la carrera clearAlert/pullAlerts (limpiar la
    // alerta al entrar bien ya no puede «resucitar» con la bajada).
    try {
      const snap = await cloud.fs.collection("alertas").get();
      const fresh = {};
      const tombs = DB.alertTombstones ?? {};
      for (const d of snap.docs) {
        const data = d.data();
        // mge-v32: la identidad de la alerta es la clave NORMALIZADA
        // del documento: el legado «@usuario» y el normalizado son
        // LA MISMA alerta y se funden en una sola entrada (manda el
        // intento más reciente; el conteo mostrado es el mayor).
        const key = normUsername(d.id);
        const lastAt = data.lastAt ?? nowMs();
        // Tumba de descarte (mge-v32): la administradora ya descartó
        // esta alerta (hasta este intento): no vuelve al panel y su
        // documento se retira de la nube al pasar — el descarte es
        // permanente en todos los equipos. Un intento posterior a la
        // tumba NO está cubierto: vuelve a alertar, como debe ser.
        if (typeof tombs[key] === "number" && lastAt <= tombs[key]) {
          if (cloud.sessionActiva) {
            try { await cloud.fs.collection("alertas").doc(d.id).delete(); } catch { /* se reintenta en la próxima bajada */ }
          }
          continue;
        }
        const entry = {
          username: key, accountExists: data.accountExists ? 1 : 0,
          attempts: data.attempts ?? 1, lastAt,
          updatedAt: data.updatedAt ?? lastAt,
        };
        const prev = fresh[key];
        if (!prev) fresh[key] = entry;
        else {
          if (entry.lastAt > prev.lastAt) { prev.lastAt = entry.lastAt; prev.accountExists = entry.accountExists; }
          prev.attempts = Math.max(prev.attempts, entry.attempts);
          prev.updatedAt = Math.max(prev.updatedAt, entry.updatedAt);
        }
      }
      DB.cloudAlerts = fresh;
      scheduleSave();
    } catch { /* la administradora no tiene permiso o no hay red */ }
  }

  // ----- mapeo de tablas ↔ colecciones de Firestore -----
  function studentGrupoKey(studentId) {
    const s = findRow("students", studentId);
    return s ? grupoKeyOf(s) : "";
  }
  // Identidad universal del estudiante dueño de una fila hija: las
  // colecciones hijas (asistencia, cobros por mes, notas, materiales) se
  // nombran y se enlazan por el UID del estudiante, no por su número
  // local — el número es distinto en cada equipo y usarlo como identidad
  // cruzaba registros entre equipos (la misma asistencia existía dos
  // veces en la nube, una por equipo, y nunca convergía).
  function studentUidOf(studentId) {
    const s = findRow("students", studentId);
    return s?.uid ?? null;
  }
  const CLOUD_MAP = [
    { table: "teachers", col: "maestras", docId: (r) => r.uid ?? String(r.id), keyOf: (r) => r.id, naturalKey: (r) => teacherNaturalKey(r), fields: (r) => ({ ...stripLocal(r) }) },
    { table: "students", col: "estudiantes", docId: (r) => r.uid ?? String(r.id), keyOf: (r) => r.id, naturalKey: (r) => studentNaturalKey(r), fields: (r) => ({ ...stripLocal(r), grupoKey: grupoKeyOf(r) }) },
    { table: "attendance", col: "asistencia", docId: (r) => `${studentUidOf(r.studentId) ?? r.studentUid ?? r.studentId}__${r.date}`, keyOf: (r) => `${r.studentId}|${r.date}`, findBy: (rows, d) => rows.find((r) => r.studentId === d.studentId && r.date === d.date), fields: (r) => ({ ...stripLocal(r), studentUid: studentUidOf(r.studentId), grupoKey: studentGrupoKey(r.studentId) }) },
    { table: "monthStatus", col: "cobros", docId: (r) => `${studentUidOf(r.studentId) ?? r.studentUid ?? r.studentId}__${r.year}__${r.month}`, keyOf: (r) => `${r.studentId}|${r.year}|${r.month}`, findBy: (rows, d) => rows.find((r) => r.studentId === d.studentId && r.year === d.year && r.month === d.month), fields: (r) => ({ ...stripLocal(r), studentUid: studentUidOf(r.studentId) }) },
    { table: "payments", col: "pagos", docId: (r) => `p${r.uid ?? r.id}`, keyOf: (r) => r.id, fields: (r) => ({ ...stripLocal(r), tipo: "pago" }) },
    { table: "moraPayments", col: "pagos", docId: (r) => `m${r.uid ?? r.id}`, keyOf: (r) => r.id, fields: (r) => ({ ...stripLocal(r), tipo: "mora" }) },
    // P17: aplicaciones de mensualidad por mes, en su propia colección.
    { table: "paymentApplications", col: "aplicaciones", docId: (r) => `a${r.uid ?? r.id}`, keyOf: (r) => r.id, fields: (r) => ({ ...stripLocal(r) }) },
    { table: "achievements", col: "logros", docId: (r) => r.uid ?? String(r.id), keyOf: (r) => r.id, findBy: null, fields: (r) => ({ ...stripLocal(r), studentUid: studentUidOf(r.studentId), grupoKey: studentGrupoKey(r.studentId) }) },
    { table: "scheduleEntries", col: "horarios", docId: (r) => r.uid ?? String(r.id), keyOf: (r) => r.id, fields: (r) => ({ ...stripLocal(r), grupoKey: grupoKeyOf(r) }) },
    { table: "grades", col: "calificaciones", docId: (r) => `${studentUidOf(r.studentId) ?? r.studentUid ?? r.studentId}__${r.subject}__${r.period}`, keyOf: (r) => `${r.studentId}|${r.subject}|${r.period}`, findBy: (rows, d) => rows.find((r) => r.studentId === d.studentId && r.subject === d.subject && r.period === d.period), fields: (r) => ({ ...stripLocal(r), studentUid: studentUidOf(r.studentId), grupoKey: studentGrupoKey(r.studentId) }) },
    { table: "calendarEvents", col: "calendario", docId: (r) => r.uid ?? String(r.id), keyOf: (r) => r.id, fields: (r) => ({ ...stripLocal(r) }) },
    { table: "crmProspects", col: "prospectos", docId: (r) => r.uid ?? String(r.id), keyOf: (r) => r.id, fields: (r) => ({ ...stripLocal(r) }) },
    { table: "studentMaterials", col: "materiales", docId: (r) => studentUidOf(r.studentId) ?? r.studentUid ?? String(r.studentId), keyOf: (r) => r.studentId, findBy: (rows, d) => rows.find((r) => r.studentId === d.studentId), fields: (r) => ({ ...stripLocal(r), studentUid: studentUidOf(r.studentId), grupoKey: studentGrupoKey(r.studentId) }) },
    // P6: el historial lleva su grupoKey (del grupo destino, o del de
    // origen si no hay destino) para que las reglas de la nube lo acoten
    // a la maestra TITULAR de ese grupo.
    // I-1: el historial se nombra por su UID, no por el número local:
    // dos equipos ya no se pisan la «entrada n.º 5» del otro.
    { table: "historyLog", col: "historial", docId: (r) => r.uid ?? String(r.id), keyOf: (r) => r.id, fields: (r) => { const g = parseGroupLabel(r.toGroup) ?? parseGroupLabel(r.fromGroup); return { ...stripLocal(r), grupoKey: g ? `${g.grade}|${g.section}|${g.tanda}` : "" }; } },
    // P3: entendidos por persona (docId «usuario__evento»): cada quien
    // sincroniza SOLO los suyos; las reglas lo exigen igual.
    { table: "reminderAcks", col: "entendidos", docId: (r) => `${r.username}__${r.eventId}`, keyOf: (r) => `${r.username}|${r.eventId}`, findBy: (rows, d) => rows.find((r) => r.username === d.username && r.eventId === d.eventId), fields: (r) => ({ ...stripLocal(r) }) },
    { table: "importRows", col: "importaciones", docId: (r) => r.uid ?? String(r.id), keyOf: (r) => r.id, fields: (r) => ({ ...stripLocal(r) }) },
    // I-5: «teacherEnrollments» (colección «matriculas») YA NO se
    // sincroniza como tabla viva: los conteos por maestra se DERIVAN de
    // la lista de estudiantes en cada equipo (fuente única, mge-v13) y
    // nadie la lee como fuente. La tabla local se conserva por
    // compatibilidad, pero no baja ni sube: ni cuota ni conflictos.
    { table: "staffMembers", col: "personal", docId: (r) => r.uid ?? String(r.id), keyOf: (r) => r.id, fields: (r) => ({ ...stripLocal(r) }) },
  ];
  // R-3 (M-4): vista reducida de estudiantes para la Coordinadora —
  // mismos documentos SIN teléfono del tutor (Firestore no oculta
  // campos sueltos: la vista es otra colección). La escriben solo
  // gestión (espejo al subir cada estudiante); la Coordinadora baja de
  // aquí en vez de la colección completa.
  const STUDENTS_PUBLIC_MAP = { table: "students", col: "estudiantesPublicos", docId: (r) => r.uid ?? String(r.id), keyOf: (r) => r.id, naturalKey: (r) => studentNaturalKey(r), fields: (r) => { const f = { ...stripLocal(r), grupoKey: grupoKeyOf(r) }; delete f.guardianPhone; return f; } };
  function stripLocal(r) {
    const { updatedAt, ...rest } = r;
    void updatedAt;
    return rest;
  }
  function mapFor(table) { return CLOUD_MAP.find((m) => m.table === table) ?? null; }

  // ── CONTEXTO DE FUSIÓN INDEXADO (mge-v18) ─────────────────────────
  // Fusionar documento a documento con barridos (find) por documento
  // es cuadrático: la bajada completa de una base enferma (~21 mil
  // documentos sobre ~21 mil filas) tardó 12,3 s medidos en el arnés,
  // en tramos síncronos tan largos que ni el temporizador de 4 s de
  // sessionInfo podía disparar — la pantalla de carga esperaba a la
  // tormenta entera. El contexto indexa la tabla UNA vez por bajada
  // (por uid, por id, por clave compuesta, por clave natural y por
  // docId) y se mantiene al día con cada alta/cambio/baja de la propia
  // bajada: cada fusión pasa a ser O(1) con la misma semántica «el
  // primero que casa» de los barridos.
  function makeMergeCtx(map) {
    const ctx = { byUid: new Map(), byId: new Map(), byKey: new Map(), byNatural: new Map(), byDocId: new Map(), studentByUid: new Map() };
    for (const s of DB.tables.students) if (s.uid != null && !ctx.studentByUid.has(s.uid)) ctx.studentByUid.set(s.uid, s);
    // Los alias de generaciones colapsadas resuelven a su conservado.
    for (const [loserUid, keeperUid] of Object.entries(DB.uidAliases ?? {})) {
      const keeper = ctx.studentByUid.get(keeperUid);
      if (keeper && !ctx.studentByUid.has(loserUid)) ctx.studentByUid.set(loserUid, keeper);
    }
    for (const r of DB.tables[map.table]) mergeCtxAdd(ctx, map, r);
    return ctx;
  }
  function mergeCtxKeys(map, row) {
    const out = {};
    try { out.key = String(map.keyOf(row)); } catch { /* fila incompleta */ }
    try { out.doc = map.docId(row); } catch { /* fila incompleta */ }
    if (map.naturalKey) { try { out.nat = map.naturalKey(row); } catch { /* fila incompleta */ } }
    return out;
  }
  function mergeCtxAdd(ctx, map, row) {
    if (row.uid != null && !ctx.byUid.has(row.uid)) ctx.byUid.set(row.uid, row);
    if (row.id != null && !ctx.byId.has(row.id)) ctx.byId.set(row.id, row);
    const k = mergeCtxKeys(map, row);
    if (k.key !== undefined && !ctx.byKey.has(k.key)) ctx.byKey.set(k.key, row);
    if (k.doc !== undefined && !ctx.byDocId.has(k.doc)) ctx.byDocId.set(k.doc, row);
    if (k.nat !== undefined && !ctx.byNatural.has(k.nat)) ctx.byNatural.set(k.nat, row);
  }
  function mergeCtxRemove(ctx, map, row) {
    // Al retirar una fila, si otra fila comparte la misma clave, el
    // índice pasa a apuntar a ESA (el barrido original la encontraría).
    const refill = (mp, key, pick) => {
      if (key === undefined || mp.get(key) !== row) return;
      mp.delete(key);
      for (const r of DB.tables[map.table]) { if (r !== row && pick(r) === key) { mp.set(key, r); break; } }
    };
    if (row.uid != null) refill(ctx.byUid, row.uid, (r) => r.uid);
    if (row.id != null) refill(ctx.byId, row.id, (r) => r.id);
    const k = mergeCtxKeys(map, row);
    refill(ctx.byKey, k.key, (r) => { try { return String(map.keyOf(r)); } catch { return undefined; } });
    refill(ctx.byDocId, k.doc, (r) => { try { return map.docId(r); } catch { return undefined; } });
    refill(ctx.byNatural, k.nat, (r) => { try { return map.naturalKey ? map.naturalKey(r) : undefined; } catch { return undefined; } });
  }
  function mergeCtxRefresh(ctx, map, row) { mergeCtxRemove(ctx, map, row); mergeCtxAdd(ctx, map, row); }

  // Contador de choques de identidad vistos por la fusión (mge-v19):
  // afterLoginSync lo compara antes/después de la bajada completa
  // para saber si la nube AÚN guarda perdedores vivos y toca re-armar
  // la pasada de deduplicación con tumbas (arreglo 3).
  let mergeClashSeen = 0;
  // Fusiona un documento de la nube en la tabla local: gana el updatedAt mayor.
  function mergeRemoteDoc(map, docId, data, ctx = null) {
    // Corrección P13/P14 (NaN y duplicados): la colección «pagos» guarda
    // DOS tipos de documento (pagos y moras, distinguidos por `tipo` y
    // por el prefijo del id). Sin este filtro, una mora se fusionaba en
    // la tabla de pagos como una fila sin montos (totales «RD$NaN» y
    // líneas de pago fantasma/duplicadas) y viceversa.
    if (map.table === "payments" && data.tipo != null && data.tipo !== "pago") return false;
    if (map.table === "moraPayments" && data.tipo != null && data.tipo !== "mora") return false;
    if (map.table === "payments" && !String(docId).startsWith("p")) return false;
    if (map.table === "moraPayments" && !String(docId).startsWith("m")) return false;
    const rows = DB.tables[map.table];
    const { grupoKey, tipo, _deleted, studentUid, ...fields } = data;
    void grupoKey; void tipo;
    const remoteUpdated = typeof data.updatedAt === "number" ? data.updatedAt : 0;
    // Las filas hijas viajan con el UID de su estudiante: se traduce al
    // número local de ESTE equipo antes de emparejar por clave natural.
    // Sin traducir, la misma asistencia/nota/material se creaba dos
    // veces (una por cada numeración) y los conjuntos nunca convergían.
    if (studentUid != null) {
      let stu = ctx ? (ctx.studentByUid.get(studentUid) ?? null) : DB.tables.students.find((s) => s.uid === studentUid);
      // Alias de identidad (mge-v18): el documento hijo trae el uid de
      // una generación YA COLAPSADA de su estudiante; el alias lo lleva
      // al conservado y el hijo se fusiona con él, no queda huérfano.
      if (!stu && DB.uidAliases && DB.uidAliases[studentUid]) {
        stu = DB.tables.students.find((s) => s.uid === DB.uidAliases[studentUid]) ?? null;
      }
      if (stu) fields.studentId = stu.id;
      // mge-v21: si el uid NO se pudo traducir (el estudiante ya no
      // existe en este equipo), la fila conserva el studentUid de su
      // documento: es su identidad de contenido — la limpieza de
      // huérfanos lo usa para re-apuntar la fila si el dueño aparece
      // y, si no, para tumbar el documento REAL de la nube (cuyo
      // docId se nombra con ese uid, no con el número local).
      else fields.studentUid = studentUid;
    }
    let local = null;
    if (map.findBy) {
      if (ctx) { try { local = ctx.byKey.get(String(map.keyOf(fields))) ?? null; } catch { local = null; } }
      else local = map.findBy(rows, fields) ?? null;
    }
    // S-1: identidad por CONTENIDO — un documento con la misma clave
    // natural que una fila local ES el mismo estudiante/maestra aunque
    // traiga otro uid (otra «generación» de identidad): se fusiona en la
    // fila y la identidad perdedora queda condenada a tumba, para que
    // la nube también converja a UN solo documento por registro.
    let identityClash = false;
    if (!local && map.naturalKey) {
      const nk = map.naturalKey(fields);
      local = ctx ? (ctx.byNatural.get(nk) ?? null) : (rows.find((r) => map.naturalKey(r) === nk) ?? null);
      if (local && fields.uid && local.uid && fields.uid !== local.uid) { identityClash = true; mergeClashSeen += 1; }
    }
    // C-2: la identidad en la nube es el uid. Se busca primero por uid y
    // luego por el docId calculado (uid, o el legado numérico en filas
    // aún sin uid). El legado por número SOLO casa con filas que todavía
    // no tienen uid: casar por número con una fila que ya tiene OTRO uid
    // pisaría un registro distinto con este — eso era el bug C-2.
    if (!local && fields.uid) local = ctx ? (ctx.byUid.get(fields.uid) ?? null) : (rows.find((r) => r.uid === fields.uid) ?? null);
    if (!local) local = ctx ? (ctx.byDocId.get(docId) ?? null) : (rows.find((r) => map.docId(r) === docId) ?? null);
    if (!local) {
      if (ctx) { const cand = ctx.byKey.get(String(fields.id ?? docId)) ?? null; local = cand && !cand.uid ? cand : null; }
      else local = rows.find((r) => !r.uid && String(map.keyOf(r)) === String(fields.id ?? docId)) ?? null;
    }
    // ALIAS LEGADO (arreglo del bucle 29-11-2026): un documento SIN uid
    // es la identidad VIEJA (numérica) de un registro. Si la fila local
    // con ese número ya tiene uid, son el MISMO registro visto por su
    // puerta vieja — las instantáneas de la nube llegan tarde y lo
    // encontraban «sin pareja», creando un DUPLICADO sin uid que luego
    // se migraba con OTRO uid: dos identidades eternas para un mismo
    // registro, conjuntos distintos por equipo y subidas en círculo.
    // El documento legado se trata como alias de la fila con uid: si
    // trae algo más nuevo se aplica SOBRE ella (conservando su uid) y
    // el alias queda condenado a tumba; si no, se ignora. Un documento
    // CON uid jamás entra por esta puerta: ese sí sería otro registro.
    let aliasLocal = null;
    if (!local && !fields.uid && !map.findBy) {
      if (ctx) { const cand = ctx.byKey.get(String(fields.id ?? docId)) ?? null; aliasLocal = cand && cand.uid ? cand : null; }
      else aliasLocal = rows.find((r) => r.uid && String(map.keyOf(r)) === String(fields.id ?? docId)) ?? null;
    }
    // Adopción: la fila local sin uid que casó con un documento con uid
    // pasa a llevar ESA identidad en adelante.
    if (local && !local.uid && fields.uid) { local.uid = fields.uid; if (ctx) mergeCtxRefresh(ctx, map, local); scheduleSave(); }
    if (_deleted) {
      // Una tumba solo mata al registro cuya identidad nombra: si la
      // fila vive bajo OTRO docId (su uid) y la tumba no lleva ese uid,
      // es la tumba del ALIAS legado — el registro sigue vivo en su
      // documento nuevo y NO se borra (así perdió el teléfono a casi
      // todos sus estudiantes: las tumbas de la migración C-2 le
      // borraban las filas cuyas copias con uid su bajada incremental
      // no alcanzaba a ver). Tampoco se borra una fila con cambios
      // locales aún sin subir: su subida la defiende (gana el más
      // reciente) y la tumba se reevalúa en la próxima bajada.
      const target = local ?? aliasLocal;
      if (!target) return false;
      // mge-v22 (blindaje): una tumba SIN sello expreso jamás mata a
      // un estudiante o una maestra que no sea de ejemplo en este
      // equipo — venga de donde venga (así cayeron 75 estudiantes
      // reales el 2026-12-01: tumbas fabricadas por la fusión de un
      // perfil enfermo en modo ejemplo). El registro se conserva y
      // el rechazo queda anotado en el diagnóstico visible.
      if ((map.table === "students" || map.table === "teachers") && target.isExample !== 1 && data.explicit !== true) {
        noteShield("refusedTombs", `${map.table}:${target.firstNames ?? target.name ?? target.id}`);
        return false;
      }
      if (target.uid && fields.uid !== target.uid && map.docId(target) !== docId) return false;
      if (dirty.has(dirtyKeyFor(map.table, target.id))) return false;
      if (target.studentId != null && dirty.has(`${map.table}:${target.studentId}`)) return false;
      if ((target.updatedAt ?? 0) <= remoteUpdated) {
        const i = rows.indexOf(target);
        if (i !== -1) rows.splice(i, 1);
        if (ctx) mergeCtxRemove(ctx, map, target);
        scheduleSave();
        return true;
      }
      return false;
    }
    if (aliasLocal) {
      if (remoteUpdated > (aliasLocal.updatedAt ?? 0)) {
        const keepId = aliasLocal.id;
        const keepUid = aliasLocal.uid;
        if (ctx) mergeCtxRemove(ctx, map, aliasLocal);
        Object.assign(aliasLocal, guardExampleStamp(map, aliasLocal, fields), { updatedAt: remoteUpdated });
        aliasLocal.id = keepId;
        aliasLocal.uid = keepUid;
        if (ctx) mergeCtxAdd(ctx, map, aliasLocal);
        // El contenido nuevo se republica bajo el docId-uid y el alias
        // numérico queda condenado: la nube conserva UNA identidad.
        // Arreglo 2 (mge-v19): si el alias ya estaba condenado y su
        // tumba sigue pendiente, no se fabrica otra tumba ni otra
        // clave de borrado — solo se republica el contenido aplicado.
        if (!loserCondemned(map.table, docId, null)) {
          condemnLoser(map.table, keepId, docId, null, fields.isExample === 1);
          dirty.add(`del:${map.table}:${keepId}`);
        }
        markDirty(map.table, keepId);
        scheduleSave();
        return true;
      }
      return false;
    }
    if (local) {
      if (remoteUpdated > (local.updatedAt ?? 0)) {
        const keepId = local.id;
        if (identityClash) {
          // Gana el documento remoto: el docId-uid local anterior es la
          // identidad perdedora — queda condenado para que la nube lo
          // marque borrado y no resucite como copia. Arreglo 2
          // (mge-v19): una condena ya registrada con su tumba
          // pendiente no se vuelve a fabricar en cada bajada.
          if (!loserCondemned(map.table, map.docId(local), local.uid)) {
            condemnLoser(map.table, local.id, map.docId(local), local.uid, local.isExample === 1);
            dirty.add(`del:${map.table}:u${local.uid}`);
          }
          // Alias: los hijos de la identidad local perdedora siguen a
          // la ganadora (mge-v18).
          if (map.table === "students" && local.uid && fields.uid && local.uid !== fields.uid) {
            if (!DB.uidAliases) DB.uidAliases = {};
            DB.uidAliases[local.uid] = fields.uid;
          }
        }
        if (ctx) mergeCtxRemove(ctx, map, local);
        Object.assign(local, guardExampleStamp(map, local, fields), { updatedAt: remoteUpdated });
        if (keepId != null) local.id = keepId;
        if (ctx) mergeCtxAdd(ctx, map, local);
        scheduleSave();
        return true;
      }
      if (identityClash) {
        // Gana la fila local: el documento remoto es la copia perdedora
        // y queda condenado igual (la nube converge a un documento).
        // Arreglo 2 (mge-v19): este era el generador que corría en
        // CADA bajada del perdedor — con la condena ya registrada y su
        // tumba pendiente, no se genera nada nuevo.
        // mge-v22 (blindaje — LA rama del incidente 127→52): si el
        // documento perdedor NO es de ejemplo, NO se condena. Su tumba
        // mataría al estudiante en todos los equipos sanos si esta
        // copia local jamás llega a la nube (copia divergente de un
        // perfil enfermo): el ganador local no tiene por qué existir
        // en la nube, y sin documento ganador que lo resucite, la
        // pérdida es permanente y se propaga. El perdedor de ejemplo
        // sí se condena como siempre: su contenido vive en la fila
        // local y su identidad es desechable.
        const shieldedClash = (map.table === "students" || map.table === "teachers") && fields.isExample !== 1;
        if (!shieldedClash && !loserCondemned(map.table, docId, fields.uid)) {
          condemnLoser(map.table, local.id, docId, fields.uid, fields.isExample === 1);
          dirty.add(`del:${map.table}:u${fields.uid}`);
        } else if (shieldedClash) {
          noteShield("refusedTombs", `condena omitida en choque: ${map.table}:${fields.uid ?? docId}`);
        }
        // Alias: los hijos de la generación remota perdedora siguen a
        // la fila conservada (mge-v18).
        if (map.table === "students" && fields.uid && local.uid && fields.uid !== local.uid) {
          if (!DB.uidAliases) DB.uidAliases = {};
          DB.uidAliases[fields.uid] = local.uid;
        }
        scheduleSave();
      }
      return false;
    }
    // Guardia anti-resurrección: si ESTE equipo borró el registro hace
    // poco (hay tumba local con su docId y marca igual o más nueva), la
    // copia vieja que aún circula por la nube no lo revive.
    if (DB.tombstones.some((t) => t.table === map.table && t.docId === docId && (t.updatedAt ?? 0) >= remoteUpdated)) return false;
    const row = { ...fields, updatedAt: remoteUpdated };
    if (map.findBy || map.table === "studentMaterials" || map.table === "teacherEnrollments" || map.table === "attendance" || map.table === "monthStatus") {
      row.id = nextId(map.table);
      if (fields.id != null && map.table !== "studentMaterials") row.id = fields.id;
    }
    // C-2: si el id numérico del equipo de origen ya lo usa OTRA fila
    // local (un registro distinto), la copia recibe un id local libre:
    // el registro no se pierde ni pisa al otro; su identidad en la nube
    // sigue siendo su uid.
    if (typeof row.id === "number" && (ctx ? ctx.byId.has(row.id) : rows.some((r) => r.id === row.id))) row.id = nextId(map.table);
    rows.push(row);
    if (ctx) mergeCtxAdd(ctx, map, row);
    if (typeof row.id === "number") DB.seq[map.table] = Math.max(DB.seq[map.table] ?? 0, row.id);
    scheduleSave();
    return true;
  }
  // ── DEDUPLICACIÓN POR CONTENIDO (S-1) ───────────────────────────────
  // Colapsa las copias del mismo estudiante/maestra conservando el
  // registro MÁS COMPLETO (un registro real pesa más que uno de ejemplo;
  // ante empate gana el más reciente): los datos hijos de las copias
  // perdedoras se re-apuntan a la conservada (sin duplicar los que la
  // conservada ya tiene) y las perdedoras se borran — con tumba cuando
  // la pasada corre contra la nube, para que no resuciten en ningún
  // equipo. Devuelve cuántas copias se colapsaron.
  function rowCompleteness(r) {
    let n = r?.isExample === 1 ? 0 : 1000;
    for (const v of Object.values(r ?? {})) {
      if (v !== null && v !== "" && v !== "[]" && v !== 0) n += 1;
    }
    return n;
  }
  function pickKeeper(group) {
    let best = null;
    for (const r of group) {
      if (!best) { best = r; continue; }
      const c = rowCompleteness(r) - rowCompleteness(best);
      if (c > 0 || (c === 0 && (r.updatedAt ?? 0) > (best.updatedAt ?? 0))) best = r;
    }
    return best;
  }
  const STUDENT_CHILD_TABLES = ["attendance", "monthStatus", "payments", "moraPayments", "paymentApplications", "achievements", "grades"];
  function childNaturalKey(table, r) {
    if (table === "attendance") return `${r.date}`;
    if (table === "monthStatus") return `${r.year}|${r.month}`;
    if (table === "grades") return `${r.subject}|${r.period}`;
    return null;
  }
  // Contexto indexado de la deduplicación (mge-v18): la primera versión
  // resolvía cada copia perdedora con barridos completos de TODAS las
  // tablas hijas y un `.some` por hijo — cuadrático sobre una base
  // enferma (~21 mil filas). El contexto se construye UNA vez por
  // pasada: hijos por estudiante, claves naturales de los hijos de cada
  // conservado y bloques por nombre de maestra; colapsar pasa a ser
  // O(filas) con la MISMA semántica de antes.
  function makeDedupContext(table) {
    const ctx = { childByStudent: new Map(), keeperKeys: new Map(), materialsByStudent: new Map(), entriesByName: new Map(), enrollmentsByName: new Map() };
    if (table === "students") {
      for (const t of STUDENT_CHILD_TABLES) {
        const byStudent = new Map();
        for (const r of DB.tables[t]) {
          const arr = byStudent.get(r.studentId) ?? [];
          arr.push(r); byStudent.set(r.studentId, arr);
        }
        ctx.childByStudent.set(t, byStudent);
        ctx.keeperKeys.set(t, new Map());
      }
      for (const m of DB.tables.studentMaterials) {
        const arr = ctx.materialsByStudent.get(m.studentId) ?? [];
        arr.push(m); ctx.materialsByStudent.set(m.studentId, arr);
      }
    } else {
      for (const e of DB.tables.scheduleEntries) {
        const arr = ctx.entriesByName.get(e.teacherName) ?? [];
        arr.push(e); ctx.entriesByName.set(e.teacherName, arr);
      }
      for (const e of DB.tables.teacherEnrollments) {
        const arr = ctx.enrollmentsByName.get(e.teacherName) ?? [];
        arr.push(e); ctx.enrollmentsByName.set(e.teacherName, arr);
      }
    }
    return ctx;
  }
  function keeperChildKeys(ctx, t, keeperId) {
    const perTable = ctx.keeperKeys.get(t);
    let set = perTable.get(keeperId);
    if (!set) {
      set = new Set();
      for (const r of ctx.childByStudent.get(t).get(keeperId) ?? []) {
        const ck = childNaturalKey(t, r);
        if (ck !== null) set.add(ck);
      }
      perTable.set(keeperId, set);
    }
    return set;
  }
  function collapseStudentCopies(loser, keeper, withDelete, ctx, noTomb = false) {
    // noTomb (mge-v22): perdedor y conservado comparten uid — la nube
    // conoce UNA sola identidad; todo retiro de este empalme es solo
    // local, jamás genera tumbas (tumbar el documento compartido
    // mataría también al conservado en todos los equipos).
    for (const t of STUDENT_CHILD_TABLES) {
      const byStudent = ctx.childByStudent.get(t);
      const children = byStudent.get(loser.id) ?? [];
      if (children.length === 0) continue;
      const ckOf = (r) => childNaturalKey(t, r);
      const keeperSet = keeperChildKeys(ctx, t, keeper.id);
      const moved = [];
      for (const child of [...children]) {
        const ck = ckOf(child);
        const clash = ck !== null && keeperSet.has(ck);
        if (clash) {
          if (withDelete && !noTomb) deleteRow(t, child.id);
          else { const i = DB.tables[t].indexOf(child); if (i !== -1) DB.tables[t].splice(i, 1); }
        } else {
          if (withDelete) updateRow(t, child.id, { studentId: keeper.id });
          else child.studentId = keeper.id;
          if (ck !== null) keeperSet.add(ck);
          moved.push(child);
        }
      }
      byStudent.set(loser.id, []);
      if (moved.length > 0) {
        const kArr = byStudent.get(keeper.id) ?? [];
        kArr.push(...moved);
        byStudent.set(keeper.id, kArr);
      }
    }
    const mats = ctx.materialsByStudent.get(loser.id) ?? [];
    if (mats.length > 0) {
      const keeperHas = (ctx.materialsByStudent.get(keeper.id) ?? []).length > 0;
      const movedM = [];
      for (const m of [...mats]) {
        if (keeperHas) {
          if (withDelete && !noTomb) deleteRow("studentMaterials", m.studentId);
          else { const i = DB.tables.studentMaterials.indexOf(m); if (i !== -1) DB.tables.studentMaterials.splice(i, 1); }
        } else if (withDelete) {
          m.studentId = keeper.id; m.updatedAt = nowMs();
          dirty.add(`studentMaterials:${keeper.id}`);
          scheduleSave();
          movedM.push(m);
        } else { m.studentId = keeper.id; movedM.push(m); }
      }
      ctx.materialsByStudent.set(loser.id, []);
      if (movedM.length > 0) ctx.materialsByStudent.set(keeper.id, movedM);
    }
    // ALIAS DE IDENTIDAD (mge-v18): la identidad perdedora queda
    // apuntando a la conservada. Los documentos HIJOS de la copia
    // (asistencias, notas, meses) viajan con el uid de SU generación:
    // sin alias, al bajar ya no encuentran a su estudiante (la copia
    // se colapsó en el arranque) y quedarían huérfanos en vez de
    // fusionarse con el conservado, como hacía la pasada de entrada.
    if (loser.uid && keeper.uid && loser.uid !== keeper.uid) {
      if (!DB.uidAliases) DB.uidAliases = {};
      DB.uidAliases[loser.uid] = keeper.uid;
    }
    if (withDelete && !noTomb) deleteRow("students", loser.id);
    else { const i = DB.tables.students.indexOf(loser); if (i !== -1) DB.tables.students.splice(i, 1); }
  }
  function collapseOneGroup(table, group, withDelete, ctx) {
    if (group.length < 2) return 0;
    const keeper = pickKeeper(group);
    if (!keeper) return 0;
    let collapsed = 0;
    for (const loser of group) {
      if (loser === keeper) continue;
      // mge-v22 (blindaje del colapso): el grupo ya garantiza
      // identidad de contenido IDÉNTICA (misma clave natural) — son
      // generaciones del mismo registro, no dos personas. El colapso
      // es seguro por construcción: el conservado queda marcado para
      // subir (su documento existirá en la nube y resucita al
      // registro en cualquier equipo que obedezca la tumba del
      // perdedor) y el alias uid perdedor → conservado queda
      // persistido como constancia recuperable. La ÚNICA forma
      // letal era perdedor y conservado con el MISMO uid: tumbar el
      // documento compartido mataba también al conservado — ese
      // empalme es solo local, sin tumba (noTomb).
      const sameUid = loser.uid != null && keeper.uid != null && loser.uid === keeper.uid;
      if (!sameUid && loser.isExample !== 1) {
        noteShield("guardedCollapses", `${table}:${loser.firstNames ?? loser.name ?? loser.id}`);
      }
      if (table === "students") collapseStudentCopies(loser, keeper, withDelete, ctx, sameUid);
      else {
        // Maestras: lo que cuelga del nombre (bloques de horario y
        // conteos) pasa al nombre conservado, y la vinculación de
        // cuenta también si la conservada no tiene la suya.
        if (loser.name !== keeper.name) {
          for (const e of ctx.entriesByName.get(loser.name) ?? []) {
            if (e.teacherName !== loser.name) continue;
            if (withDelete) updateRow("scheduleEntries", e.id, { teacherName: keeper.name });
            else e.teacherName = keeper.name;
          }
          for (const e of ctx.enrollmentsByName.get(loser.name) ?? []) {
            if (e.teacherName === loser.name) e.teacherName = keeper.name;
          }
        }
        if (loser.userId && !keeper.userId) {
          if (withDelete) updateRow("teachers", keeper.id, { userId: loser.userId });
          else keeper.userId = loser.userId;
        }
        // mge-v22: mismo uid = empalme solo local, sin tumba.
        if (withDelete && !sameUid) deleteRow("teachers", loser.id);
        else { const i = DB.tables.teachers.indexOf(loser); if (i !== -1) DB.tables.teachers.splice(i, 1); }
      }
      collapsed += 1;
    }
    if (withDelete && collapsed > 0) markDirty(table, keeper.id);
    return collapsed;
  }
  function dedupGroupsOf(table) {
    const keyOf = table === "students" ? studentNaturalKey : teacherNaturalKey;
    const groups = new Map();
    for (const r of DB.tables[table]) {
      const k = keyOf(r);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    return [...groups.values()];
  }
  function dedupByNaturalKey(table, withDelete) {
    const ctx = makeDedupContext(table);
    let collapsed = 0;
    for (const group of dedupGroupsOf(table)) collapsed += collapseOneGroup(table, group, withDelete, ctx);
    return collapsed;
  }
  // Variante EN TROZOS (mge-v18): la misma pasada, pero cediendo el
  // hilo entre grupos para no congelar la pantalla en una base grande.
  // La usa la limpieza de arranque diferida (tras la primera pintura).
  async function dedupByNaturalKeyChunked(table, withDelete) {
    const ctx = makeDedupContext(table);
    let collapsed = 0;
    let n = 0;
    for (const group of dedupGroupsOf(table)) {
      collapsed += collapseOneGroup(table, group, withDelete, ctx);
      n += 1;
      if (n % 20 === 0) await new Promise((r) => setTimeout(r, 0));
    }
    return collapsed;
  }
  function notifyUiRefresh() {
    try { window.postMessage({ type: "hatch:space:query-invalidated", payload: { queryKeys: [] } }, window.location.origin); } catch { /* noop */ }
  }
  // ── LIMPIEZA DE HUÉRFANOS (mge-v21) ─────────────────────────────
  // Registros hijos (pagos, aplicaciones, moras, estados de mes,
  // asistencia, notas, materiales, logros) cuyo estudiante YA NO
  // EXISTE: restos de la era de ejemplo que la carga inicial real no
  // alcanzó — su studentId apuntaba a estudiantes de generaciones ya
  // retiradas (no estaban en la tabla al cargar) o su documento vivía
  // solo en la nube y bajó después, cuando la poda de ejemplos (que
  // solo cubre estudiantes y maestras) ya no corría. Invisibles en
  // los módulos (que derivan por estudiante real), pero vivos en los
  // respaldos totales como «#124». La pasada es idempotente y corre
  // tras la carga real y en cada entrada de la administradora hasta
  // quedar limpia; cada borrado va por deleteRow: tumba local y
  // tumba en la nube con el docId correcto.
  // SEGURIDAD: un registro SOLO se retira si su studentId no es de
  // NINGÚN estudiante existente Y su identidad de contenido tampoco
  // lo salva: si la fila guarda el uid de su estudiante (studentUid,
  // conservado por la fusión cuando no pudo traducirlo) y ese uid —
  // o su alias de generación colapsada — es de un estudiante vivo,
  // la fila se RE-APUNTA a su dueño en vez de borrarse.
  const ORPHAN_CHILD_TABLES = ["attendance", "monthStatus", "payments", "paymentApplications", "moraPayments", "achievements", "grades", "studentMaterials"];
  let orphanSweepReport = null;
  // ------------------------------------------------------------------
  // EL BLINDAJE (mge-v22) — incidente 127→52 del 2026-12-01: un perfil
  // en MODO EJEMPLO con copias divergentes de estudiantes reales (otra
  // identidad, misma clave natural, marcas frescas) condenó en su
  // bajada los documentos canónicos de la nube y empujó 75 tumbas; los
  // equipos sanos las aplicaron sin defensa y perdieron 75 estudiantes
  // para siempre (reproducido en el arnés v22 sobre el código anterior).
  // Regla de construcción desde v22: NINGÚN proceso de sincronización
  // (bajada, fusión, poda, deduplicación, huérfanos, restablecimiento)
  // puede eliminar ni tumbar a un estudiante o una maestra que NO sea
  // de ejemplo, en ningún equipo, nunca. Las únicas tumbas que un
  // equipo obedece contra un registro real son las EXPRESAS (acción
  // puntual de la administradora/directora sobre ese registro, sello
  // «explicit») y las de ejemplo (sello «ex: 1»). Todo rechazo se
  // cuenta aquí y queda anotado en el registro persistido
  // `DB.shieldLog`; la interfaz lo ve en `cloudSync.shield`.
  let shieldReport = { refusedTombs: 0, guardedCollapses: 0, mutedDeletes: 0, exampleStampsBlocked: 0, at: null };
  function noteShield(kind, detail) {
    shieldReport = { ...shieldReport, [kind]: (shieldReport[kind] ?? 0) + 1, at: nowMs() };
    try {
      const log = Array.isArray(DB.shieldLog) ? DB.shieldLog : (DB.shieldLog = []);
      log.push({ at: nowMs(), kind, detail: String(detail ?? "").slice(0, 120) });
      if (log.length > 50) log.splice(0, log.length - 50);
    } catch { /* la base aún no existe: el conteo en memoria basta */ }
    scheduleSave();
  }
  // mge-v22 (blindaje): una vez real, siempre real — al fusionar, un
  // documento remoto jamás vuelve «de ejemplo» a una fila local que no
  // lo es. Esa marca heredada era la que luego armaba la poda de
  // ejemplos y la deduplicación contra los estudiantes de la carga
  // real.
  function guardExampleStamp(map, local, fields) {
    if ((map.table === "students" || map.table === "teachers") && local.isExample !== 1 && fields.isExample === 1) {
      noteShield("exampleStampsBlocked", `${map.table}:${local.firstNames ?? local.name ?? local.id}`);
      return { ...fields, isExample: local.isExample ?? 0 };
    }
    return fields;
  }
  // ── PASADA CORRECTIVA DE GEMELOS DE CARGA (mge-v23) ─────────────
  // La deduplicación por contenido agrupa por la CLAVE NATURAL, que
  // incluye la fecha de ingreso: dos filas del MISMO niño — la de la
  // lista oficial (fecha en blanco) y una copia anterior con la fecha
  // ya completada a mano — jamás comparten grupo. Y dos filas locales
  // que comparten uid (la carga insertó la fila nueva AL LADO de la
  // vieja con la misma identidad determinista, el 179 = 127 + 52 del
  // 2026-12-01) tampoco pasan por la fusión al bajar: son «el mismo
  // documento» para el motor. Esta pasada agrupa por la CLAVE DÉBIL
  // (sin fecha) y por uid compartido, y funde cada grupo en UNA fila:
  // manda la fila de la carga (la más reciente), enriquecida ANTES de
  // colapsar con lo completado que le falte (fecha de ingreso,
  // teléfono del tutor) tomado de las copias, y los hijos se
  // re-apuntan con la maquinaria de siempre (collapseStudentCopies:
  // alias de uid persistido; empalme solo local, sin tumba, cuando el
  // perdedor comparte el uid del conservado).
  // Convivencia con el blindaje S1–S7: S3 ya permite el colapso entre
  // filas del mismo registro; aquí el grupo es el mismo NIÑO real por
  // nombre+grupo — identidad de contenido del niño, no de la fila — y
  // la fusión no nace de obedecer una sincronización ajena sino de la
  // pasada de la propia app al entrar, con las tumbas de la
  // deduplicación de siempre para los perdedores de uid distinto. El
  // blindaje queda intacto. Idempotente: sin gemelos no toca nada, y
  // corre en cada entrada hasta quedar limpio (mge-v27: con CUALQUIER
  // rol, no solo la Administradora).
  function fuseStudentTwins() {
    if (!DB) return 0;
    // ELEGIBILIDAD (blindaje de la propia pasada): la maquinaria de
    // fusión direcciona por el id local numérico — los hijos cuelgan
    // de él y el retiro también. Una fila sin id válido (recién
    // materializada de la nube en ESTA misma entrada: en la ventana
    // de la sincronización de entrada hay filas que aún traen el id
    // en null) o con el id repetido en otra fila no puede fundirse
    // sin ambigüedad: se deja intacta y la fusión, si aplica, ocurre
    // en una entrada posterior, cuando ya tenga su id. Sin esta
    // guarda, un conjunto de filas aún sin id se agruparía como si
    // fueran «el mismo» registro y la pasada fundiría estudiantes
    // reales distintos (lo cazó el arnés reset-dirty-wm: los 34
    // estudiantes de la nube no deben fundirse jamás entre sí).
    const all = DB.tables.students.filter((s) => s.isExample !== 1);
    const idCount = new Map();
    for (const r of all) {
      if (Number.isInteger(r.id) && r.id > 0) idCount.set(r.id, (idCount.get(r.id) ?? 0) + 1);
    }
    const rows = all.filter((r) => Number.isInteger(r.id) && r.id > 0 && idCount.get(r.id) === 1);
    if (rows.length < 2) return 0;
    // Unión de conjuntos sobre la POSICIÓN de la fila (la identidad
    // del objeto), nunca sobre un campo que pueda venir vacío o
    // repetido: mismo uid o misma clave débil = mismo niño.
    const parent = new Map(rows.map((r, i) => [i, i]));
    const find = (x) => {
      let root = x;
      while (parent.get(root) !== root) root = parent.get(root);
      let cur = x;
      while (parent.get(cur) !== root) { const nxt = parent.get(cur); parent.set(cur, root); cur = nxt; }
      return root;
    };
    const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
    const byWeak = new Map();
    const byUid = new Map();
    rows.forEach((r, i) => {
      const wk = studentWeakKey(r);
      if (byWeak.has(wk)) union(byWeak.get(wk), i); else byWeak.set(wk, i);
      if (r.uid) { if (byUid.has(r.uid)) union(byUid.get(r.uid), i); else byUid.set(r.uid, i); }
    });
    const groups = new Map();
    rows.forEach((r, i) => {
      const root = find(i);
      const arr = groups.get(root);
      if (arr) arr.push(r); else groups.set(root, [r]);
    });
    const twinGroups = [...groups.values()].filter((g) => g.length > 1);
    if (twinGroups.length === 0) return 0;
    const ctx = makeDedupContext("students");
    let fused = 0;
    for (const group of twinGroups) {
      // Conservado: la fila de la carga (createdAt más reciente);
      // desempates deterministas: updatedAt más reciente, id menor.
      const sorted = [...group].sort((a, b) => ((b.createdAt ?? 0) - (a.createdAt ?? 0)) || ((b.updatedAt ?? 0) - (a.updatedAt ?? 0)) || (a.id - b.id));
      const keeper = sorted[0];
      // Enriquecer ANTES de colapsar: lo completado que la fila de la
      // carga no trae y una copia sí (fecha de ingreso, teléfono).
      const patch = {};
      if (!keeper.entryDate) {
        const src = sorted.find((s) => s !== keeper && !!s.entryDate);
        if (src) patch.entryDate = src.entryDate;
      }
      if (!keeper.guardianPhone) {
        const src = sorted.find((s) => s !== keeper && !!s.guardianPhone);
        if (src) patch.guardianPhone = src.guardianPhone;
      }
      if (Object.keys(patch).length > 0) {
        if (patch.entryDate) {
          patch.missing = JSON.stringify(parseArr(keeper.missing).filter((f) => f !== "entryDate"));
        }
        updateRow("students", keeper.id, patch);
      }
      for (const loser of sorted.slice(1)) {
        const sameUid = loser.uid != null && keeper.uid != null && loser.uid === keeper.uid;
        collapseStudentCopies(loser, keeper, true, ctx, sameUid);
        fused += 1;
      }
      markDirty("students", keeper.id);
    }
    if (fused > 0) noteShield("fusedStudentTwins", `${fused} gemelo(s) de estudiantes fundidos en la entrada`);
    return fused;
  }
  // ── PASADA CORRECTIVA DE GEMELOS DE ACTIVIDADES (mge-v24) ──────
  // Las actividades del Calendario tampoco tenían identidad por
  // contenido: cada equipo que sembraba (o restauraba) los ejemplos
  // creaba las mismas 5 actividades con uid aleatorio distinto, y al
  // sincronizar convivían DOS veces en Mes, Lista, Inicio y los
  // recordatorios (auditoría 2026-12-01: 12 filas, 7 únicas). Esta
  // pasada, hermana de fuseStudentTwins, agrupa por uid compartido y
  // por identidad de contenido (título + fecha + hora + categoría) y
  // funde cada grupo en UNA actividad: manda la más reciente, los
  // «entendidos» (P3) de las copias se re-apuntan a la conservada y
  // las copias se retiran (empalme solo local si comparten el uid —
  // el mismo documento de la nube —; tumba si su uid es otro).
  // También retira la actividad ESPURIA titulada exactamente
  // «Próximos» sin categoría válida: ninguna vía del código puede
  // crearla (las únicas llamadas a saveEvent toman el título del
  // formulario o de una actividad existente; el literal «Próximos»
  // no existe en cliente, servidor, motor ni semilla — es un dato
  // ajeno que entró en la base enferma), así que se trata por su
  // patrón y no renace: crearla a mano exigiría escribir ese título
  // con una categoría inválida, algo que el formulario no permite.
  // Guarda de elegibilidad = la de v23: solo filas con id local
  // válido y único. Idempotente; corre en cada entrada hasta quedar
  // en cero (mge-v27: con cualquier rol).
  // mge-v31 (C3): la clave de contenido compara la MISMA actividad
  // aunque sus generaciones la escribieran con formatos distintos —
  // era el hueco por el que los 5 eventos de diciembre se veían
  // DOBLES en un equipo con la copia vieja (auditoría 2026-12-05):
  // la fecha como «07/12/2026» contra «2026-12-07», la hora como
  // «8:00 a. m.» contra «08:00» y el guion largo «—» del título
  // contra el corto «-» producían claves distintas para el mismo
  // evento y la fusión no lo veía. La normalización es SOLO de
  // formato (guiones, fecha a ISO, hora a «HH:MM» de 24 h, y el
  // texto con la normalización de siempre de la casa: minúsculas
  // sin acentos): dos actividades que difieren en título, día, hora
  // real o categoría siguen teniendo claves distintas y jamás se
  // funden.
  function eventTextKey(s) {
    return normKeyText(String(s ?? "").replace(/[‐-―]/g, "-"));
  }
  function eventDateKey(v) {
    const s = String(v ?? "").trim();
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
    m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
    if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    return s;
  }
  function eventTimeKey(v) {
    if (typeof v === "number" && Number.isFinite(v)) {
      // Minutos desde medianoche (el formato de la jornada).
      const h = Math.floor(v / 60); const min = v % 60;
      return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
    }
    const s = String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    if (!s) return "";
    const m = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(a\.?\s*m\.?|p\.?\s*m\.?)?$/);
    if (!m) return s;
    let h = Number(m[1]);
    const ap = (m[3] ?? "").replace(/[.\s]/g, "");
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
    return `${String(h).padStart(2, "0")}:${m[2]}`;
  }
  function eventContentKey(e) {
    return [
      eventTextKey(e.title ?? ""),
      eventDateKey(e.date ?? ""),
      eventTimeKey(e.time ?? ""),
      eventTextKey(e.category ?? ""),
    ].join("|");
  }
  function fuseEventTwins() {
    if (!DB) return 0;
    const all = DB.tables.calendarEvents;
    const idCount = new Map();
    for (const r of all) {
      if (Number.isInteger(r.id) && r.id > 0) idCount.set(r.id, (idCount.get(r.id) ?? 0) + 1);
    }
    const rows = all.filter((r) => Number.isInteger(r.id) && r.id > 0 && idCount.get(r.id) === 1);
    let removed = 0;
    // (b) La espuria «Próximos» sin categoría válida se retira tal cual.
    const validCats = new Set([...BASE_CATS, ...DB.tables.calendarCategories.map((c) => c.name)]);
    for (const r of [...rows]) {
      if (String(r.title ?? "").trim() === "Próximos" && !validCats.has(String(r.category ?? "").trim())) {
        deleteRow("calendarEvents", r.id);
        removed += 1;
      }
    }
    const alive = rows.filter((r) => DB.tables.calendarEvents.includes(r));
    if (alive.length >= 2) {
      // Unión de conjuntos sobre la POSICIÓN de la fila (como en
      // fuseStudentTwins): mismo uid o misma clave de contenido =
      // la misma actividad.
      const parent = new Map(alive.map((r, i) => [i, i]));
      const find = (x) => {
        let root = x;
        while (parent.get(root) !== root) root = parent.get(root);
        let cur = x;
        while (parent.get(cur) !== root) { const nxt = parent.get(cur); parent.set(cur, root); cur = nxt; }
        return root;
      };
      const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
      const byKey = new Map();
      const byUid = new Map();
      alive.forEach((r, i) => {
        const k = eventContentKey(r);
        if (byKey.has(k)) union(byKey.get(k), i); else byKey.set(k, i);
        if (r.uid) { if (byUid.has(r.uid)) union(byUid.get(r.uid), i); else byUid.set(r.uid, i); }
      });
      const groups = new Map();
      alive.forEach((r, i) => {
        const root = find(i);
        const arr = groups.get(root);
        if (arr) arr.push(r); else groups.set(root, [r]);
      });
      for (const group of [...groups.values()].filter((g) => g.length > 1)) {
        // Conservada: la tocada más recientemente; desempate, id menor.
        const sorted = [...group].sort((a, b) => ((b.updatedAt ?? 0) - (a.updatedAt ?? 0)) || (a.id - b.id));
        const keeper = sorted[0];
        // Enriquecer antes de colapsar: si a la conservada le falta la
        // hora y una copia la trae (grupo por uid con campos cruzados).
        if (keeper.time == null) {
          const src = sorted.find((e) => e !== keeper && e.time != null);
          if (src) updateRow("calendarEvents", keeper.id, { time: src.time });
        }
        for (const loser of sorted.slice(1)) {
          // Los «entendidos» de la copia pasan a la conservada (si la
          // misma persona ya entendió la conservada, el duplicado se
          // retira: un entendido por persona y actividad).
          for (const ack of [...DB.tables.reminderAcks]) {
            if (ack.eventId !== loser.id) continue;
            const dupe = DB.tables.reminderAcks.some((a) => a !== ack && a.username === ack.username && a.eventId === keeper.id);
            if (dupe) deleteRow("reminderAcks", ack.id);
            else updateRow("reminderAcks", ack.id, { eventId: keeper.id });
          }
          const sameUid = loser.uid != null && keeper.uid != null && loser.uid === keeper.uid;
          if (sameUid) {
            // Mismo documento en la nube: empalme solo local, sin tumba.
            const i = DB.tables.calendarEvents.indexOf(loser);
            if (i !== -1) DB.tables.calendarEvents.splice(i, 1);
          } else {
            deleteRow("calendarEvents", loser.id);
          }
          removed += 1;
        }
        markDirty("calendarEvents", keeper.id);
      }
    }
    if (removed > 0) noteShield("fusedEventTwins", `${removed} actividad(es) duplicada(s)/espuria(s) retiradas en la entrada`);
    return removed;
  }
  // ── PASADA CORRECTIVA DE GEMELOS DE BLOQUES (mge-v27) ──────────
  // Los bloques del horario eran la ÚNICA tabla que la fusión de
  // entrada no cubría: cada equipo que sembraba (o restauraba) el
  // horario creaba los mismos bloques con uid aleatorio distinto y al
  // sincronizar convivían DOS (o más) veces en la misma celda — la
  // carga de una maestra salía imposible (67,2 h) y los conflictos se
  // contaban por miles (verificado en vivo 2026-12-03). Esta pasada,
  // hermana de fuseStudentTwins/fuseEventTwins, agrupa por uid
  // compartido y por la identidad de contenido de la v23
  // (scheduleDupKey: grado+sección+tanda+día+inicio+asignatura+
  // maestra+marca) y funde cada grupo en UN bloque con la regla del
  // conservado del colapso v23 (collapseScheduleDuplicates). La copia
  // que comparte el uid de la conservada es el mismo documento de la
  // nube: empalme solo local, sin tumba; la de uid distinto se retira
  // con deleteRow (tumba). Guarda de elegibilidad = la de v23/v24:
  // solo filas con id local válido y único. Idempotente; desde v27
  // corre en la entrada de CUALQUIER rol, como las demás fusiones.
  function fuseScheduleTwins() {
    if (!DB) return 0;
    const all = DB.tables.scheduleEntries;
    const idCount = new Map();
    for (const r of all) {
      if (Number.isInteger(r.id) && r.id > 0) idCount.set(r.id, (idCount.get(r.id) ?? 0) + 1);
    }
    const rows = all.filter((r) => Number.isInteger(r.id) && r.id > 0 && idCount.get(r.id) === 1);
    if (rows.length < 2) return 0;
    const parent = new Map(rows.map((r, i) => [i, i]));
    const find = (x) => {
      let root = x;
      while (parent.get(root) !== root) root = parent.get(root);
      let cur = x;
      while (parent.get(cur) !== root) { const nxt = parent.get(cur); parent.set(cur, root); cur = nxt; }
      return root;
    };
    const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
    const byKey = new Map();
    const byUid = new Map();
    rows.forEach((r, i) => {
      const k = scheduleDupKey(r);
      if (byKey.has(k)) union(byKey.get(k), i); else byKey.set(k, i);
      if (r.uid) { if (byUid.has(r.uid)) union(byUid.get(r.uid), i); else byUid.set(r.uid, i); }
    });
    const groups = new Map();
    rows.forEach((r, i) => {
      const root = find(i);
      const arr = groups.get(root);
      if (arr) arr.push(r); else groups.set(root, [r]);
    });
    let removed = 0;
    for (const group of [...groups.values()].filter((g) => g.length > 1)) {
      // Conservado: la regla determinista del colapso v23 sobre el grupo.
      const { kept } = collapseScheduleDuplicates(group);
      const keeper = kept[0];
      if (!keeper) continue;
      for (const loser of group) {
        if (loser === keeper) continue;
        const sameUid = loser.uid != null && keeper.uid != null && loser.uid === keeper.uid;
        if (sameUid) {
          const i = DB.tables.scheduleEntries.indexOf(loser);
          if (i !== -1) DB.tables.scheduleEntries.splice(i, 1);
        } else {
          deleteRow("scheduleEntries", loser.id);
        }
        removed += 1;
      }
      markDirty("scheduleEntries", keeper.id);
    }
    if (removed > 0) noteShield("fusedScheduleTwins", `${removed} bloque(s) gemelo(s) del horario fundidos en la entrada`);
    return removed;
  }
  // ── COLAPSO DE APLICACIONES DUPLICADAS (mge-v31, B) ────────────
  // La mitad defensiva de la idempotencia de aplicaciones: las
  // duplicadas que YA viven en la nube (nacidas antes de la identidad
  // determinista: una edición re-aplicó con uid al azar y la tumba de
  // la aplicación vieja no llegó — octubre aplicado dos veces en
  // vivo) bajan como dos filas del mismo (pago, mes) y esta pasada,
  // al final de cada bajada, las funde en UNA: conserva la tocada más
  // recientemente (desempate: la de identidad determinista, luego el
  // id menor) y retira las demás — con tumba si su uid es otro
  // documento, con empalme solo local si comparten el documento.
  // GUARDA: solo colapsa grupos donde TODAS las filas son del mismo
  // estudiante (paymentId es un número local del equipo que creó el
  // pago: si los studentId difieren, no son el mismo pago y no se
  // toca nada). Idempotente; sin duplicadas es un no-op barato.
  function collapseApplicationDuplicates() {
    if (!DB) return 0;
    const rows = DB.tables.paymentApplications;
    if (!rows || rows.length < 2) return 0;
    const groups = new Map();
    for (const r of rows) {
      const k = applicationNaturalKey(r);
      if (!k) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    let removed = 0;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      if (!group.every((r) => r.studentId === group[0].studentId)) continue;
      const detUid = naturalUidFor("paymentApplications", group[0]);
      const sorted = [...group].sort((a, b) => ((b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        || ((b.uid === detUid) - (a.uid === detUid)) || (a.id - b.id));
      const keeper = sorted[0];
      for (const loser of sorted.slice(1)) {
        const sameUid = loser.uid != null && keeper.uid != null && loser.uid === keeper.uid;
        if (sameUid) {
          const i = DB.tables.paymentApplications.indexOf(loser);
          if (i !== -1) DB.tables.paymentApplications.splice(i, 1);
        } else {
          deleteRow("paymentApplications", loser.id);
        }
        removed += 1;
      }
      if (removed > 0) markDirty("paymentApplications", keeper.id);
    }
    if (removed > 0) {
      noteShield("collapsedApplicationDuplicates", `${removed} aplicación(es) de pago duplicada(s) fundidas en la bajada`);
      scheduleSave();
    }
    return removed;
  }
  function sweepOrphanChildren() {
    if (!DB) return 0;
    const ids = new Set(DB.tables.students.map((s) => s.id));
    let removed = 0;
    for (const t of ORPHAN_CHILD_TABLES) {
      for (const r of [...DB.tables[t]]) {
        if (ids.has(r.studentId)) continue;
        const suid = r.studentUid ?? null;
        if (suid) {
          const owner = DB.tables.students.find((s) => s.uid === suid)
            ?? (DB.uidAliases && DB.uidAliases[suid]
              ? DB.tables.students.find((s) => s.uid === DB.uidAliases[suid])
              : null);
          if (owner) { r.studentId = owner.id; continue; }
        }
        deleteRow(t, t === "studentMaterials" ? r.studentId : r.id);
        removed += 1;
      }
    }
    if (removed > 0) scheduleSave();
    orphanSweepReport = { removed, at: nowMs() };
    return removed;
  }
  // Avance discreto de la limpieza de arranque (visible en getData →
  // cloudSync.bootCleanup): cuántas copias colapsó en este equipo.
  let bootCleanupReport = null;
  async function bootCleanup() {
    // Cede el hilo antes de empezar: la entrada nunca espera a esto.
    await new Promise((r) => setTimeout(r, 0));
    if (!DB) return;
    try {
      const cs = await dedupByNaturalKeyChunked("students", false);
      const ct = await dedupByNaturalKeyChunked("teachers", false);
      bootCleanupReport = { students: cs, teachers: ct };
      if (cs + ct > 0) {
        sanitizeDirtyQueue(false);
        scheduleSave();
        notifyUiRefresh();
      }
    } catch { /* la pasada de la entrada (con tumbas) reintenta al entrar */ }
  }
  // C-6 (consolidación 29-11-2026): marcas de agua de bajada por
  // colección — SOLO de este equipo (localStorage; jamás se sincronizan:
  // son el «hasta dónde ya bajé» de ESTE aparato). Con marca, la bajada
  // pide solo lo cambiado desde entonces, con 60 s de solape por los
  // relojes distintos entre equipos. Un equipo al día ya no re-lee el
  // colegio entero en cada bajada ni en cada refresco de 30 s.
  // S-4: `pullWm` APUNTA al objeto guardado dentro de la base (initDb lo
  // enlaza): marcas y datos comparten almacén y destino. Guardar las
  // marcas = guardar la base (persistDb las lleva en la misma foto).
  let pullWm = {};
  function savePullWm() { scheduleSave(); }
  async function pullCollection(map, myGroups, forceFull = false, wantDocs = false) {
    if (cloud.mode !== "cloud" || !cloud.fs) return null;
    let q = cloud.fs.collection(map.col);
    if (map.table === "reminderAcks") {
      // P3: cada persona baja SOLO sus entendidos (las reglas de la nube
      // no dejan leer los de otra persona).
      const me = cloud.lastUser?.username;
      if (!me) return null;
      q = q.where("username", "==", me);
    }
    if (myGroups && ["estudiantes", "asistencia", "materiales", "logros", "calificaciones"].includes(map.col)) {
      if (myGroups.length === 0) return null;
      q = q.where("grupoKey", "in", myGroups.slice(0, 30));
    }
    // Incremental SOLO cuando: el equipo ya adoptó la nube una vez (la
    // primera bajada es siempre completa: sustituye al ejemplo), la
    // consulta no va acotada por grupos (Firestore pediría un índice
    // compuesto al mezclar «in» con «>») y no es la colección personal
    // de entendidos. Los documentos marcados borrados también llevan
    // updatedAt: los borrados llegan igual por esta vía.
    // La marca es POR TABLA, no por colección: «pagos» guarda dos tablas
    // (pagos y moras) que bajan en paralelo, y con marca compartida la
    // bajada de una avanzaba la marca sobre documentos de la otra que
    // aún no había procesado — quedaban invisibles para siempre.
    const wm = (!forceFull && !myGroups && map.table !== "reminderAcks" && getSettingsMap()["cloud_synced_once"] === "1")
      ? (pullWm[map.table] ?? 0) : 0;
    if (wm > 0) q = q.where("updatedAt", ">", wm - 60000);
    const snap = await withWriteTimeout(q.get(), 20000);
    let changed = false;
    const seen = new Set();
    // Claves naturales vistas en ESTA bajada (para la poda de ejemplo
    // de pullAll: un registro cuyo CONTENIDO está en la nube jamás se
    // poda, aunque su identidad local sea otra generación).
    const seenKeys = map.naturalKey ? new Set() : null;
    // Solo cuando la limpieza lo pide: la foto docId → datos de ESTA
    // bajada, para derivar el trabajo pendiente contra lo que la nube
    // YA refleja (limpieza reanudable, mge-v13) sin releer la colección.
    const docs = wantDocs ? new Map() : null;
    let maxSeen = wm;
    // Fusión EN TROZOS con contexto indexado (mge-v18): la tormenta de
    // fusiones de una bajada completa ya no ahoga el hilo — cada 250
    // documentos se cede el turno (temporizadores, toques y las
    // respuestas de la app se intercalan) y cada fusión es O(1).
    const mergeCtx = makeMergeCtx(map);
    const docList = snap.docs;
    for (let i = 0; i < docList.length; i++) {
      const d = docList[i];
      seen.add(d.id);
      const data = d.data();
      if (docs) docs.set(d.id, data);
      if (seenKeys && data && !data._deleted) { try { seenKeys.add(map.naturalKey(data)); } catch { /* doc incompleto */ } }
      if (typeof data?.updatedAt === "number" && data.updatedAt > maxSeen) maxSeen = data.updatedAt;
      if (mergeRemoteDoc(map, d.id, data, mergeCtx)) changed = true;
      if (i > 0 && i % 250 === 0) await new Promise((r) => setTimeout(r, 0));
    }
    if (maxSeen > (pullWm[map.table] ?? 0)) { pullWm[map.table] = maxSeen; savePullWm(); }
    if (changed) notifyUiRefresh();
    return { seen, seenKeys, full: wm === 0, docs };
  }
  // mge-v32: ¿la identidad VIVA de Firebase Auth es una sesión real?
  // La bandera sessionActiva es un estado local, pero Firestore juzga
  // la identidad que va EN la petición: si el hueco de Auth está
  // vacío (restauración en curso, desalojo de una anónima) o lo ocupa
  // una anónima (las firmas temporales de withSignedSlot y de los
  // canjes), TODA lectura y escritura sale rechazada con
  // permission-denied. Correr la pasada en ese estado no sincroniza
  // nada y solo ENSUCIA el «Registro de fallos recientes» — en vivo
  // llenó el registro (30) al primer arranque tras una actualización.
  // Sin identidad real, la pasada se DIFIERE en silencio: no se anota
  // ningún fallo y la sincronización no cambia (la siguiente señal —
  // la entrada, el intervalo de 30 s, el primer plano, la reconexión
  // — la corre con la sesión lista). Con la identidad correcta, los
  // errores reales se reportan exactamente como antes.
  function cloudIdentityReady() {
    const au = cloud.auth?.currentUser;
    return !!au && !au.isAnonymous;
  }
  async function pullAll(role, teacherRec, forceFull = false) {
    if (cloud.mode !== "cloud") return { errors: [{ collection: "(nube)", code: "sin-modo-nube", message: "La nube no está activa en este equipo." }] };
    // mge-v34: la bajada exige la identidad PROBADA (la misma guarda
    // que el empuje desde v32, ahora también para bajar): sin ella se
    // difiere en silencio, sin ráfaga de permission-denied por
    // colección en el registro (teléfono, 09:09 y 10:27).
    const au = cloud.auth?.currentUser;
    if (!cloud.sessionActiva || !cloudIdentityReady() || cloud.verifiedUid !== au?.uid) {
      return { errors: [], deferred: true };
    }
    // mge-v34: si la identidad cambia a mitad de la bajada (refresco,
    // salida, desalojo), la pasada se difiere en silencio: los
    // rechazos de una identidad que ya no es la probada no se anotan.
    const pullUid = au.uid;
    const identityStill = () => cloud.auth?.currentUser?.uid === pullUid
      && cloud.verifiedUid === pullUid && cloud.sessionActiva;
    let deferredMid = false;
    const myGroups = role === "Maestra" ? gruposForProfile(teacherRec) : null;
    const jobs = [];
    // v29: los fallos de BAJADA ya no se tragan en silencio por
    // colección: se recogen con su código real, se anotan en el
    // diagnóstico y pullAll los devuelve (el restablecimiento los
    // usa para no fingir éxito con las tablas vacías).
    const pullErrors = [];
    const notePullErr = (collection) => (e) => {
      if (!identityStill()) { deferredMid = true; return; }
      // mge-v34: los errores se recogen y se anota UNA sola línea al
      // final de la pasada, no una por colección.
      pullErrors.push({ collection, code: errCode(e), message: String(e?.message ?? "") });
    };
    let studentCloudIds = null; // ids de «estudiantes» vistos en la nube
    let studentSeenKeys = null; // claves naturales vistas en la nube
    let studentPullFull = false; // ¿la bajada de estudiantes fue COMPLETA?
    const pushJob = (map, groups) => {
      if (map.table === "students") {
        jobs.push(pullCollection(map, groups, forceFull).then((res) => { if (res?.seen) studentCloudIds = res.seen; if (res?.seenKeys) studentSeenKeys = res.seenKeys; if (res?.full) studentPullFull = true; }).catch(notePullErr(map.col)));
      } else {
        jobs.push(pullCollection(map, groups, forceFull).catch(notePullErr(map.col)));
      }
    };
    for (const map of CLOUD_MAP) {
      if (role === "Coordinadora" && ["estudiantes", "asistencia", "cobros", "pagos", "aplicaciones", "materiales", "importaciones"].includes(map.col)) {
        // R-3 (M-4): la coordinadora baja la VISTA REDUCIDA de
        // estudiantes (sin teléfono del tutor), nunca la completa.
        if (map.col === "estudiantes") pushJob(STUDENTS_PUBLIC_MAP, null);
        continue;
      }
      if (role === "Maestra" && ["cobros", "pagos", "aplicaciones", "prospectos", "importaciones", "personal"].includes(map.col)) continue;
      if ((role === "Directora" || role === "Coordinadora") && map.col === "personal") continue;
      pushJob(map, myGroups);
    }
    if (!identityStill()) { await Promise.all(jobs); return { errors: [], deferred: true }; }
    // Ajustes y categorías (documentos únicos).
    try {
      const aj = await withWriteTimeout(cloud.fs.collection("ajustes").doc("general").get(), 15000);
      if (aj.exists) {
        const data = aj.data();
        if ((data.updatedAt ?? 0) > (getSettingsMap()["__cloud_updated"] ? Number(getSettingsMap()["__cloud_updated"]) : 0)) {
          for (const [k, v] of Object.entries(data.values ?? {})) {
            // mge-v22: las claves de estado local nunca se aplican
            // desde la nube (ver el empuje de ajustes).
            if (k === "example_mode" || k === "cloud_synced_once") continue;
            const row = DB.tables.settings.find((r) => r.key === k);
            if (row) row.value = String(v); else DB.tables.settings.push({ key: k, value: String(v), updatedAt: data.updatedAt ?? nowMs() });
          }
          pruneV20Settings(data.values ?? {});
          scheduleSave();
        }
      }
    } catch (e) { notePullErr("ajustes")(e); }
    // B6: la configuración del año escolar baja de su propio documento
    // (ajustes/anoEscolar), con la regla de siempre: gana el más reciente.
    try {
      const ano = await withWriteTimeout(cloud.fs.collection("ajustes").doc("anoEscolar").get(), 15000);
      if (ano.exists) {
        const data = ano.data();
        const row = DB.tables.settings.find((r) => r.key === "school_year_config");
        if (typeof data.value === "string" && (data.updatedAt ?? 0) > (row?.updatedAt ?? 0)) {
          if (row) { row.value = data.value; row.updatedAt = data.updatedAt ?? nowMs(); }
          else DB.tables.settings.push({ key: "school_year_config", value: data.value, updatedAt: data.updatedAt ?? nowMs() });
          scheduleSave();
        }
      }
    } catch (e) { notePullErr("ajustes/anoEscolar")(e); }
    try {
      const cat = await withWriteTimeout(cloud.fs.collection("categorias").doc("lista").get(), 15000);
      if (cat.exists) {
        const data = cat.data();
        const names = Array.isArray(data.names) ? data.names : [];
        const localNames = DB.tables.calendarCategories.map((c) => c.name);
        if (JSON.stringify([...names].sort()) !== JSON.stringify([...localNames].sort())) {
          // I-3: si este equipo tiene una subida de categorías
          // PENDIENTE, la bajada no borra las locales aún no subidas:
          // se fusiona por UNIÓN y la subida posterior publica el
          // conjunto completo. Sin pendiente, manda la lista de la nube.
          const merged = dirty.has("calendarCategories:all")
            ? [...new Set([...names, ...localNames])]
            : names;
          DB.tables.calendarCategories = merged.map((n) => ({ name: n, updatedAt: data.updatedAt ?? nowMs() }));
          scheduleSave();
        }
      }
    } catch (e) { notePullErr("categorias")(e); }
    if ((role === "Administradora" || role === "Directora") && identityStill()) {
      try {
        const profiles = await listProfiles();
        // mge-v33 (todas las cuentas): si una cuenta cruzó el puente
        // gemelo y su ficha vieja quedó atrás (las reglas vigentes no
        // dejan borrarla a la propia cuenta), la administradora la
        // retira al sincronizar: queda UNA ficha por cuenta. Solo se
        // retira la que la ficha nueva declara como su anterior.
        if (role === "Administradora") {
          const byUsername = new Map();
          for (const p of profiles) {
            const list = byUsername.get(p.data.username) ?? [];
            list.push(p); byUsername.set(p.data.username, list);
          }
          for (const list of byUsername.values()) {
            if (list.length < 2) continue;
            for (const p of list) {
              if (list.some((q) => q.uid !== p.uid && q.data.previousUid === p.uid)) {
                try { await cloud.fs.collection("usuarios").doc(p.uid).delete(); } catch { /* se reintenta */ }
              }
            }
          }
        }
        for (const p of profiles) profileToLocalUser(p.uid, p.data);
        // P22: la bajada también BORRA el espejo local de las cuentas que
        // ya no existen en la nube (una solicitud RECHAZADA desaparecía de
        // la nube pero quedaba para siempre en los demás equipos, porque
        // la bajada solo insertaba y actualizaba, jamás retiraba). Nunca
        // se retira la cuenta de la propia sesión ni una cuenta que aún
        // no tiene uid (solo existe en este equipo).
        const cloudUids = new Set(profiles.map((p) => p.uid));
        let pruned = false;
        for (const u of [...DB.tables.users]) {
          if (u.uid && !cloudUids.has(u.uid) && u.id !== cloud.lastUser?.id) {
            const i = DB.tables.users.indexOf(u);
            if (i !== -1) DB.tables.users.splice(i, 1);
            DB.tables.sessions = DB.tables.sessions.filter((s) => s.userId !== u.id);
            pruned = true;
          }
        }
        // mge-v33: espejos locales duplicados de la misma cuenta
        // (uid viejo + gemela) se funden en la fila vigente.
        {
          const byName = new Map();
          for (const u of DB.tables.users) {
            const list = byName.get(u.username) ?? [];
            list.push(u); byName.set(u.username, list);
          }
          for (const list of byName.values()) {
            if (list.length < 2) continue;
            const kept = [...list].sort((a, b) =>
              (cloudUids.has(b.uid) ? 1 : 0) - (cloudUids.has(a.uid) ? 1 : 0)
              || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
            for (const u of list) {
              if (u.id === kept.id) continue;
              for (const sess of DB.tables.sessions) if (sess.userId === u.id) sess.userId = kept.id;
              const i = DB.tables.users.indexOf(u);
              if (i !== -1) DB.tables.users.splice(i, 1);
              pruned = true;
            }
          }
        }
        if (pruned) { scheduleSave(); notifyUiRefresh(); }
        cloud.lastPullError = null;
      } catch (e) {
        // v28 (D1): antes este fallo se tragaba en silencio y las
        // solicitudes de registro «no existían» en los demás equipos
        // sin explicación. Ahora queda anotado y visible en el estado
        // de sincronización (la bajada se reintenta sola).
        cloud.lastPullError = "Cuentas: no se pudieron bajar las cuentas de la nube: " + errText(e) + ". Se reintenta solo.";
        pullErrors.push({ collection: "usuarios", code: errCode(e), message: String(e?.message ?? "") });
      }
    }
    if (role === "Administradora" && identityStill()) await pullAlerts();
    await Promise.all(jobs);
    if (deferredMid || !identityStill()) return { errors: [], deferred: true };
    cloud.lastPullAt = nowMs();
    // P22: la primera bajada SUSTITUYE al ejemplo: si este equipo sigue en
    // modo ejemplo y la nube ya tiene estudiantes, los de ejemplo que la
    // nube no conoce se retiran (con sus datos hijos) antes de cualquier
    // subida — el ejemplo nunca se mezcla con los datos reales.
    // SOLO con bajada COMPLETA: con la incremental, «no visto en esta
    // bajada» no significa «no existe en la nube» — podar con una foto
    // parcial borraba registros buenos de este equipo.
    if (role !== "Maestra" && studentPullFull && studentCloudIds && studentCloudIds.size > 0 && (getSettingsMap()["example_mode"] ?? "1") === "1") {
      // LA IDENTIDAD MANDA (mge-v18; era el S-6 de la auditoría y la
      // causa del «236 → 34»): la versión anterior comparaba el ID
      // NUMÉRICO local contra los docId de la nube — que ya son uid —
      // y NUNCA casaba: en una bajada completa condenaba a TODOS los
      // estudiantes con marca de ejemplo (medido en el arnés: 236 de
      // 236, la tabla entera). Ahora la poda compara la identidad de
      // verdad (el docId-uid) Y el contenido (la clave natural): un
      // estudiante cuyo contenido está en la nube jamás se poda, sea
      // cual sea su generación de identidad local.
      const studentsMap = mapFor("students");
      const doomed = DB.tables.students.filter((s) => s.isExample === 1
        && !studentCloudIds.has(studentsMap.docId(s))
        && !(studentSeenKeys && studentSeenKeys.has(studentNaturalKey(s))));
      if (doomed.length > 0) {
        const ids = new Set(doomed.map((s) => s.id));
        DB.tables.students = DB.tables.students.filter((s) => !ids.has(s.id));
        for (const t of ["attendance", "monthStatus", "payments", "moraPayments", "achievements", "grades"]) {
          DB.tables[t] = DB.tables[t].filter((r) => !ids.has(r.studentId));
        }
        DB.tables.studentMaterials = DB.tables.studentMaterials.filter((r) => !ids.has(r.studentId));
        scheduleSave();
        notifyUiRefresh();
      }
    }
    // Este equipo ya adoptó la nube: no vuelve a sembrar ejemplo.
    if (studentCloudIds && studentCloudIds.size > 0 && getSettingsMap()["cloud_synced_once"] !== "1") {
      setSetting("cloud_synced_once", "1");
    }
    if (pullErrors.length > 0) {
      const f0 = pullErrors[0];
      if (!cloud.lastPullError) {
        cloud.lastPullError = `Bajada: ${pullErrors.length} colección(es) no bajaron (${f0.collection}: ${f0.code}). Se reintenta solo; el detalle está en el Diagnóstico de sincronización.`;
      }
      // Una sola línea clara por pasada (mge-v34).
      noteSyncDiag({
        via: "pull", collection: pullErrors.map((e) => e.collection).join(", "),
        code: f0.code,
        message: `La bajada no pudo leer ${pullErrors.length} colección(es) (${pullErrors.map((e) => e.collection).join(", ")}): ${f0.message}`,
      });
    }
    // mge-v31 (B): con la foto de la nube ya fusionada en la tabla,
    // las aplicaciones de pago duplicadas del mismo (pago, mes) —
    // restos de re-aplicaciones anteriores a la identidad
    // determinista — se funden en una sola antes de que nadie lea
    // Cobros con el abono duplicado.
    try {
      if (collapseApplicationDuplicates() > 0) notifyUiRefresh();
    } catch { /* la pasada se reintenta en la próxima bajada */ }
    return { errors: pullErrors };
  }
  function subscribeCloud(role, teacherRec) {
    for (const u of cloud.unsubs) { try { u(); } catch { /* noop */ } }
    cloud.unsubs = [];
    if (cloud.mode !== "cloud" || !cloud.fs) return;
    // Cuentas en vivo para gestión: una solicitud creada en OTRO equipo
    // aparece sola en «Roles y personal» para aprobarla desde aquí.
    if (role === "Administradora" || role === "Directora") {
      try {
        cloud.unsubs.push(cloud.fs.collection("usuarios").onSnapshot((snap) => {
          let changed = false;
          // P22: los cambios «removed» también se aplican: si una cuenta
          // se borra en la nube (rechazo), desaparece de este equipo al
          // momento, no se queda como espejo eterno.
          for (const ch of snap.docChanges()) {
            if (ch.type === "removed") {
              const local = DB.tables.users.find((u) => u.uid === ch.doc.id);
              if (local && local.id !== cloud.lastUser?.id) {
                DB.tables.users.splice(DB.tables.users.indexOf(local), 1);
                DB.tables.sessions = DB.tables.sessions.filter((s) => s.userId !== local.id);
                scheduleSave();
              }
            } else {
              profileToLocalUser(ch.doc.id, ch.doc.data());
            }
            changed = true;
          }
          if (changed) notifyUiRefresh();
        }, () => { /* permiso o red: la bajada al entrar cubre */ }));
      } catch { /* noop */ }
    }
    const myGroups = role === "Maestra" ? gruposForProfile(teacherRec) : null;
    for (const map of CLOUD_MAP) {
      // C-6: las colecciones HISTÓRICAS grandes (asistencia,
      // calificaciones, pagos y sus aplicaciones, historial) ya no
      // mantienen oyente permanente: su escucha inicial re-leía el año
      // entero de documentos y era la mayor quema de la cuota gratuita
      // (50 mil lecturas/día de Spark). Se ponen al día con la bajada
      // incremental — al entrar, cada 30 s y al volver a primer plano —
      // y las demás colecciones conservan su oyente en vivo.
      if (["asistencia", "calificaciones", "pagos", "aplicaciones", "historial"].includes(map.col)) continue;
      if (role === "Maestra" && ["cobros", "pagos", "aplicaciones", "prospectos", "importaciones", "personal"].includes(map.col)) continue;
      if (role === "Coordinadora" && ["asistencia", "cobros", "pagos", "aplicaciones", "materiales", "importaciones", "personal"].includes(map.col)) continue;
      if ((role === "Directora" || role === "Coordinadora") && map.col === "personal") continue;
      // R-3: la coordinadora escucha la VISTA REDUCIDA de estudiantes.
      const subMap = role === "Coordinadora" && map.col === "estudiantes" ? STUDENTS_PUBLIC_MAP : map;
      let q = cloud.fs.collection(subMap.col);
      if (map.table === "reminderAcks") {
        const me = cloud.lastUser?.username;
        if (!me) continue;
        q = q.where("username", "==", me);
      }
      if (myGroups && ["estudiantes", "asistencia", "materiales", "logros", "calificaciones"].includes(map.col)) {
        if (myGroups.length === 0) continue;
        q = q.where("grupoKey", "in", myGroups.slice(0, 30));
      }
      try {
        cloud.unsubs.push(q.onSnapshot(async (snap) => {
          // En trozos y con contexto indexado (mge-v18): la foto
          // inicial de un oyente puede traer la colección entera y su
          // fusión no debe congelar la pantalla.
          let changed = false;
          const mergeCtx = makeMergeCtx(subMap);
          const docList = snap.docs;
          for (let i = 0; i < docList.length; i++) {
            if (mergeRemoteDoc(subMap, docList[i].id, docList[i].data(), mergeCtx)) changed = true;
            if (i > 0 && i % 250 === 0) await new Promise((r) => setTimeout(r, 0));
          }
          if (changed) notifyUiRefresh();
        }, () => { /* permiso o red: la bajada periódica cubre */ }));
      } catch { /* noop */ }
    }
  }
  // P22: aplica en local los valores del documento ajustes/general de la
  // nube (la misma fusión que hace la bajada completa).
  function applyRemoteSettings(values, stamp) {
    for (const [k, v] of Object.entries(values ?? {})) {
      if (k === "__cloud_updated") continue;
      // mge-v22: estado local del equipo; nunca viene de la nube.
      if (k === "example_mode" || k === "cloud_synced_once") continue;
      const row = DB.tables.settings.find((r) => r.key === k);
      if (row) { row.value = String(v); row.updatedAt = stamp ?? nowMs(); }
      else DB.tables.settings.push({ id: ++DB.seq.settings, key: k, value: String(v), updatedAt: stamp ?? nowMs() });
    }
    pruneV20Settings(values);
    scheduleSave();
  }
  // ── v29 (MANDATO 1): EL ERROR REAL, SIN TRADUCIR A «CONEXIÓN» ────
  // Cada fallo de la nube conserva su código verdadero (Firestore:
  // permission-denied, unauthenticated, unavailable,
  // resource-exhausted, invalid-argument…; Auth: auth/…). El registro
  // persistente DB.syncDiag guarda código, mensaje, colección,
  // documento y hora de cada fallo; «Diagnóstico de sincronización»
  // (Roles y personal, solo Administradora) lo muestra en palabras
  // claras. Prohibido volver a resumir todo como «revisa tu conexión».
  function errCode(e) {
    const c = String(e?.code ?? "");
    if (c) return c;
    const m = String(e?.message ?? "");
    if (/permission|insufficient/i.test(m)) return "permission-denied";
    if (/network|fetch|offline|internet/i.test(m)) return "unavailable";
    return "desconocido";
  }
  function errText(e) {
    const code = errCode(e);
    const plain = {
      "permission-denied": "la nube lo RECHAZA por sus reglas de seguridad (este rol o esta sesión no puede escribir ese documento)",
      "unauthenticated": "la escritura salió SIN sesión de Firebase válida (la sesión de nube no está activa en este equipo)",
      "unavailable": "la nube no respondió (red caída o servicio no disponible en este momento)",
      "resource-exhausted": "se agotó la cuota gratuita diaria de la nube (demasiados intentos de escritura)",
      "invalid-argument": "la nube rechaza el FORMATO del documento (un dato no cabe en Firestore)",
      "failed-precondition": "la nube exige una condición que este documento no cumple",
      "not-found": "el documento ya no existe en la nube",
      "deadline-exceeded": "la nube tardó demasiado en responder",
      "local-timeout": "la escritura no confirmó en 25 s (conexión trabada): se reintenta sola",
      "auth/invalid-credential": "Firebase Auth no acepta esa contraseña (la de la nube es OTRA)",
      "auth/wrong-password": "Firebase Auth no acepta esa contraseña (la de la nube es OTRA)",
      "auth/network-request-failed": "no se pudo llegar a Firebase Auth (red)",
      "auth/user-not-found": "esa cuenta no existe en Firebase Auth",
    }[code];
    return plain ? `${plain} [${code}]` : `${String(e?.message ?? "error sin mensaje")} [${code}]`;
  }
  function noteSyncDiag(entry) {
    try {
      if (!DB) return;
      if (!Array.isArray(DB.syncDiag)) DB.syncDiag = [];
      // Antirruido: el mismo fallo (vía + colección + código) no se
      // anota dos veces en menos de 60 s (las pasadas reintentan en
      // bucle y el registro debe seguir siendo legible).
      // mge-v34: también si el mismo fallo ya está en las últimas
      // líneas (antes solo se comparaba con la última y una ráfaga
      // alternada llenaba el registro igual).
      const dup = DB.syncDiag.slice(-12).some((d) => d.via === entry.via
        && d.collection === entry.collection && d.code === entry.code
        && (nowMs() - (d.at ?? 0)) < 60000);
      if (dup) return;
      DB.syncDiag.push({
        at: nowMs(), via: String(entry.via ?? "push"), collection: String(entry.collection ?? ""),
        docId: String(entry.docId ?? ""), key: String(entry.key ?? ""),
        code: String(entry.code ?? "desconocido"), message: String(entry.message ?? "").slice(0, 240),
        // mge-v36 (P7): qué versión corría este equipo al fallar.
        appVersion: APP_VERSION,
      });
      if (DB.syncDiag.length > 120) DB.syncDiag.splice(0, DB.syncDiag.length - 120);
      scheduleSave();
    } catch { /* el diagnóstico nunca rompe la sincronización */ }
  }
  // Espera con límite: una escritura de Firestore con la conexión
  // trabada puede no resolver NI rechazar jamás; sin límite, UNA sola
  // dejaba cloud.pushing clavado y la cola entera moría en silencio.
  function withWriteTimeout(promise, ms = 25000) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => {
        const e = new Error("La escritura no confirmó a tiempo.");
        e.code = "local-timeout";
        reject(e);
      }, ms)),
    ]);
  }
  // Un rechazo por PERMISOS es permanente (este rol no puede escribir ese
  // documento): reintentarlo en bucle no lo arregla. Un fallo de RED sí se
  // reintenta: la clave se queda en la cola y la app lo muestra.
  function isPermissionError(e) {
    const code = String(e?.code ?? "");
    return code.includes("permission-denied");
  }
  function schedulePush(delayMs) {
    if (cloud.mode !== "cloud") return;
    if (cloud.pushTimer) return;
    cloud.pushTimer = setTimeout(() => { cloud.pushTimer = null; void pushDirty(); }, delayMs ?? 400);
  }
  // FRENO DE VOLUMEN ANTI-CUOTA (arreglo 5, mge-v19): con una cola
  // enferma de decenas de miles de claves, la subida automática
  // quemaba en silencio la cuota diaria de escrituras de Spark
  // (20.000/día) sin poder vaciarla jamás, y el proyecto quedaba sin
  // escrituras para el uso normal. El freno distingue la cola
  // LEGÍTIMA grande (restaurar un respaldo, la limpieza heredada:
  // miles de claves reales que SÍ drenan pasada a pasada) de la cola
  // ENFERMA (trabajo reciclado que ninguna pasada logra resolver):
  //   · Cada pasada procesa como máximo PUSH_PASS_BUDGET claves, en
  //     el orden de prioridad del arreglo 4 (tumbas y estudiantes
  //     primero): la subida va POR PARTES y la app lo dice en
  //     español claro mientras la cola supere el umbral.
  //   · Si una pasada completa sobre una cola grande no resuelve
  //     NI UNA clave (la firma del reciclaje: todo rechazado o la
  //     cuota agotada), la subida automática SE DETIENE — freno
  //     duro — y el aviso lo dice; se rearma sola en la próxima
  //     entrada, al volver la conexión o al volver la app al frente,
  //     que son los disparadores naturales de sincronización.
  //   · La BAJADA nunca se frena: sigue funcionando siempre.
  // El trabajo no se borra ni se finge hecho: queda pendiente y
  // visible en el contador.
  const PUSH_BRAKE_LIMIT = 500;
  const PUSH_PASS_BUDGET = 500;
  let pushStalled = false;
  function pushBrakeMessage(n) {
    return `Hay ${n} cambios sin subir: son demasiados para subirlos de forma segura sin agotar la cuota diaria de la nube, así que la subida automática está en pausa. Tus datos están guardados en este equipo y la app sigue recibiendo lo nuevo de la nube. Avisa a la administradora para limpiar la subida pendiente.`;
  }
  function pushPartsMessage(n) {
    return `Hay ${n} cambios sin subir: se están subiendo por partes para no agotar la cuota diaria de la nube, empezando por lo más importante. No cierres la app hasta que el contador llegue a cero.`;
  }
  // PRIORIDAD DEL EMPUJE (arreglo 4, mge-v19): primero las tumbas
  // («del:» — son las que convergen la nube: borran los perdedores) y
  // las filas de estudiantes/maestras; después los ajustes/categorías
  // y el resto de hijas. Antes la foto de la cola se recorría en orden
  // de llegada y las tumbas de la deduplicación quedaban AL FINAL,
  // detrás de todo el trabajo viejo.
  function pushPriority(key) {
    if (key.startsWith("del:")) return 0;
    if (key.startsWith("students:") || key.startsWith("teachers:")) return 1;
    if (key === "settings:general" || key === "calendarCategories:all") return 2;
    return 3;
  }
  // ---------- v28 (D1): CUARENTENA de escrituras rechazadas ----------
  // Una escritura que la nube rechaza de forma PERMANENTE (las reglas
  // la niegan y la relectura confirma que la nube NO guarda nada más
  // nuevo: no es un conflicto de marcas ni un fallo de red) no puede
  // quedarse en la cabeza de la cola para siempre: bloqueaba las demás
  // subidas y, con la sesión «a medio sincronizar», también las
  // bajadas (auditoría 2026-12-05: sesiones de Administradora con la
  // cola creciendo 5→7→9 y la píldora jamás en verde). Tras 3 rechazos
  // permanentes la clave sale de la cola a la CUARENTENA de este
  // equipo: el dato sigue guardado aquí, no cuenta como pendiente, no
  // bloquea nada, la píldora lo dice con honestidad (cloudSyncInfo) y
  // la clave se reintenta una vez por entrada (si las reglas se
  // corrigen, se cura sola).
  const PUSH_REJECT_LIMIT = 3;
  // v29 (MANDATO 3a): la cuarentena de v28 SOLO contaba rechazos
  // «permission-denied» — en vivo NUNCA se activó, porque los fallos
  // reales llegan también como unauthenticated / unavailable /
  // resource-exhausted / invalid-argument y se reintentaban para
  // siempre, secuestrando la cola y las pasadas. Ahora TODO código
  // cuenta: los permanentes (las reglas o el formato jamás lo
  // aceptarán) caen a los 3 fallos seguidos; CUALQUIER otro código,
  // a los 6 fallos seguidos con el MISMO código para el MISMO
  // documento. La clave sale de la cola, el error real queda en el
  // diagnóstico y nada queda bloqueado detrás de ella.
  const PERMANENT_PUSH_CODES = new Set(["permission-denied", "unauthenticated", "invalid-argument", "failed-precondition", "not-found"]);
  const PUSH_FAIL_LIMIT_OTHER = 6;
  let quarantineArmed = true; // se rearma al cerrar sesión
  function notePushFailure(key, info) {
    if (!DB.pushFails) DB.pushFails = {};
    if (!DB.quarantined) DB.quarantined = {};
    const code = String(info?.code ?? "desconocido");
    const prev = DB.pushFails[key];
    const prevRec = prev && typeof prev === "object" ? prev : { count: typeof prev === "number" ? prev : 0, code: "" };
    const count = prevRec.code === code ? (prevRec.count ?? 0) + 1 : 1;
    DB.pushFails[key] = {
      count, code, message: String(info?.message ?? "").slice(0, 240),
      collection: String(info?.collection ?? ""), docId: String(info?.docId ?? ""), at: nowMs(),
    };
    noteSyncDiag({ via: "push", key, collection: info?.collection ?? "", docId: info?.docId ?? "", code, message: info?.message ?? "" });
    const limit = PERMANENT_PUSH_CODES.has(code) ? PUSH_REJECT_LIMIT : PUSH_FAIL_LIMIT_OTHER;
    if (count >= limit && dirty.has(key)) {
      dirty.delete(key);
      DB.quarantined[key] = {
        error: String(info?.message ?? "la nube lo rechaza"), code, at: nowMs(), fails: count,
        collection: String(info?.collection ?? ""), docId: String(info?.docId ?? ""),
      };
      delete DB.pushFails[key];
      cloud.lastPushError = "Un cambio quedó en cuarentena en este equipo: " + errText({ code, message: info?.message }) + ". Sigue guardado aquí, no bloquea lo demás y se reintenta al entrar.";
      scheduleSave();
      return true; // la clave salió de la cola: la pasada progresó
    }
    scheduleSave();
    return false;
  }
  // Compatibilidad interna: el nombre de v28 apunta a la vía nueva.
  function notePushRejection(key, message, meta = {}) {
    return notePushFailure(key, { code: meta.code ?? (String(message ?? "").includes("permission") ? "permission-denied" : "desconocido"), message, collection: meta.collection ?? "", docId: meta.docId ?? "" });
  }
  function requeueQuarantined() {
    if (!DB.quarantined) DB.quarantined = {};
    const keys = Object.keys(DB.quarantined);
    if (keys.length === 0) return;
    for (const k of keys) { dirty.add(k); if (DB.pushFails) delete DB.pushFails[k]; }
    DB.quarantined = {};
    scheduleSave();
  }
  // Subida individual de UNA fila (la vía de siempre, usada cuando no
  // hay lotes o como reintento de un lote fallido).
  async function pushOneRow(en) {
    const { key, table, map, row, ref } = en;
    const meta = { collection: map.col ?? table, docId: String(ref.id ?? "") };
    try {
      await withWriteTimeout(ref.set({ ...map.fields(row), updatedAt: row.updatedAt ?? nowMs() }));
      dirty.delete(key);
      if (DB.pushFails) delete DB.pushFails[key];
      // R-3: espejo público SIN teléfono del tutor, del que baja la
      // Coordinadora (solo gestión sube estudiantes).
      if (map.table === "students" && (cloud.lastRole === "Administradora" || cloud.lastRole === "Directora")) {
        try {
          await withWriteTimeout(cloud.fs.collection("estudiantesPublicos").doc(map.docId(row)).set({ ...STUDENTS_PUBLIC_MAP.fields(row), updatedAt: row.updatedAt ?? nowMs() }));
        } catch (e) {
          noteSyncDiag({ via: "push-espejo", collection: "estudiantesPublicos", docId: map.docId(row), code: errCode(e), message: e?.message ?? "" });
        }
      }
      return true;
    } catch (e) {
      const code = errCode(e);
      // ARREGLO 1 (mge-v19) + v29: un `permission-denied` puede ser un
      // conflicto de MARCA (esMasReciente exige marca estrictamente
      // mayor), no un rechazo real: se RE-LEE el documento y solo si
      // la nube ya guarda algo igual o más nuevo la clave sale como
      // resuelta (fusionando lo de la nube). Si no, es un fallo como
      // cualquier otro: cuenta con su código REAL hacia la cuarentena
      // (v29: también cuentan unavailable / resource-exhausted /
      // unauthenticated / local-timeout, no solo permission-denied).
      if (isPermissionError(e)) {
        const rsnap = await ref.get().catch(() => null);
        if (rsnap?.exists && (rsnap.data().updatedAt ?? 0) >= (row.updatedAt ?? 0)) {
          mergeRemoteDoc(map, ref.id, rsnap.data());
          dirty.delete(key);
          if (DB.pushFails) delete DB.pushFails[key];
          return true;
        }
      }
      cloud.lastPushError = (map.col ?? table) + ": " + errText(e) + ". El cambio sigue guardado en este equipo (no se perdió).";
      return notePushFailure(key, { code, message: e?.message ?? "", ...meta });
    }
  }
  async function pushDirty() {
    if (cloud.mode !== "cloud" || !cloud.fs || !cloud.sessionActiva || cloud.pushing) return;
    // mge-v32: misma guarda que la bajada — sin identidad real de
    // Auth, la subida se difiere en silencio en vez de anotar cada
    // escritura rechazada como fallo (la cola queda intacta y la
    // siguiente señal la reintenta con la sesión lista).
    if (!cloudIdentityReady() || cloud.verifiedUid !== cloud.auth?.currentUser?.uid) return;
    if (dirty.size === 0) return;
    if (pushStalled) {
      // Freno duro puesto: la subida automática no reintenta en
      // bucle; el aviso sigue visible y la bajada sigue viva.
      cloud.lastPushError = pushBrakeMessage(dirty.size);
      return;
    }
    const startSize = dirty.size;
    if (startSize > PUSH_BRAKE_LIMIT) cloud.lastPushError = pushPartsMessage(startSize);
    cloud.pushing = true;
    const keys = [...dirty].sort((a, b) => pushPriority(a) - pushPriority(b)).slice(0, PUSH_PASS_BUDGET);
    let madeProgress = false;
    // mge-v34 (cortacircuitos): si la conexión está trabada
    // (local-timeout / unavailable / cuota), la pasada se DETIENE en
    // vez de gastar 25 s por clave sobre una cola de cientos (la PC
    // con «Sin subir 317» detenido). La cola queda intacta, el aviso
    // dice la causa y se reintenta sola.
    let pushAbort = false;
    const fatalPush = (e) => ["local-timeout", "unavailable", "deadline-exceeded"].includes(errCode(e));
    // LOTES DE FIRESTORE (arreglo 4, mge-v19): las filas SIN conflicto
    // detectado (la nube no tiene nada más nuevo: la lectura previa ya
    // lo comprobó) se acumulan y se escriben en lotes de hasta 500
    // operaciones por commit, en vez de un viaje por clave. Si el SDK
    // no ofrece lotes (o un commit falla), cada fila staged cae a la
    // vía individual de siempre, con su misma lógica de errores.
    const canBatch = typeof cloud.fs.batch === "function";
    let batch = canBatch ? cloud.fs.batch() : null;
    let batchOps = 0;
    const staged = [];
    const flushBatch = async () => {
      if (!batch || staged.length === 0) { batch = canBatch ? cloud.fs.batch() : null; batchOps = 0; return; }
      const entries = staged.splice(0, staged.length);
      const thisBatch = batch;
      batch = canBatch ? cloud.fs.batch() : null; batchOps = 0;
      try {
        await withWriteTimeout(thisBatch.commit());
        for (const en of entries) { dirty.delete(en.key); if (DB.pushFails) delete DB.pushFails[en.key]; madeProgress = true; }
      } catch (e) {
        noteSyncDiag({ via: "push-lote", collection: "(lote)", code: errCode(e), message: e?.message ?? "" });
        if (fatalPush(e)) {
          // Conexión trabada o cuota: NO caer a la vía individual
          // clave a clave (cada una tardaría otros 25 s). La cola
          // queda como estaba y la pasada se detiene con aviso.
          pushAbort = true;
          cloud.lastPushError = "Subida en pausa: " + errText(e) + ". Los cambios siguen guardados en este equipo y se reintentan solos.";
          return;
        }
        // El lote no entró por un rechazo dentro del lote: cada fila
        // se reintenta por la vía individual, que distingue el motivo
        // clave a clave (arreglo 1 incluido).
        for (const en of entries) { if (await pushOneRow(en)) madeProgress = true; if (pushAbort) break; }
      }
    };
    try {
      for (const key of keys) {
        if (pushAbort) break;
        // La cola vive en la foto guardada (persistDb): cada clave que
        // sale queda fuera TAMBIÉN en el disco (el guardado es con
        // rebote de 120 ms: a lo sumo se repite el trabajo de ese
        // instante si la app se cierra justo ahí, nunca el conjunto).
        scheduleSave();
        if (key === "settings:general") {
          // B6: la configuración del año escolar viaja en su PROPIO
          // documento (ajustes/anoEscolar): es el ÚNICO ajuste que la
          // Directora y la Coordinadora también pueden escribir en la
          // nube (excepción deliberada, igualada en las reglas). Se
          // empuja primero y por separado del documento general.
          try {
            const cfgRow = DB.tables.settings.find((r) => r.key === "school_year_config");
            if (cfgRow) {
              const refA = cloud.fs.collection("ajustes").doc("anoEscolar");
              const snapA = await withWriteTimeout(refA.get(), 15000).catch(() => null);
              const remoteA = snapA?.exists ? (snapA.data().updatedAt ?? 0) : 0;
              if (remoteA > (cfgRow.updatedAt ?? 0) && snapA?.exists) {
                cfgRow.value = String(snapA.data().value ?? cfgRow.value);
                scheduleSave();
              } else {
                await withWriteTimeout(refA.set({ value: cfgRow.value, updatedAt: cfgRow.updatedAt ?? nowMs() }, { merge: true }), 15000);
              }
            }
          } catch (e) {
            // v29: antes este fallo se tragaba en silencio. Queda en
            // el diagnóstico con su código (la Directora y la
            // Coordinadora SÍ pueden escribir este documento; si las
            // reglas lo niegan, hay que VERLO).
            noteSyncDiag({ via: "push", key, collection: "ajustes", docId: "anoEscolar", code: errCode(e), message: e?.message ?? "" });
            if (fatalPush(e)) { pushAbort = true; cloud.lastPushError = "Subida en pausa: " + errText(e) + ". Los cambios siguen guardados en este equipo y se reintentan solos."; continue; }
          }
          const values = getSettingsMap();
          delete values["__cloud_updated"];
          // mge-v22 (blindaje): «example_mode» y «cloud_synced_once»
          // son estado de ESTE equipo y jamás viajan en el documento
          // general: un perfil en modo ejemplo no puede devolver a los
          // equipos sanos a modo ejemplo por LWW (sus marcas de ajustes
          // se refrescan en cada arranque y ganarían siempre).
          delete values["example_mode"];
          delete values["cloud_synced_once"];
          const ref = cloud.fs.collection("ajustes").doc("general");
          const snap = await withWriteTimeout(ref.get(), 15000).catch(() => null);
          const remoteUpdated = snap?.exists ? (snap.data().updatedAt ?? 0) : 0;
          // P22: la marca del documento general es la del cambio local MÁS
          // RECIENTE, no «ahora»: antes era nowMs() siempre, así que un
          // equipo nuevo empujaba sus precios POR DEFECTO sobre los de la
          // nube aunque la nube fuera más nueva.
          const localUpdated = DB.tables.settings.reduce((m, r) => Math.max(m, r.updatedAt ?? 0), 0);
          // El documento general solo lo escribe la administradora (así
          // lo dicen las reglas): si este rol no puede, el rechazo no
          // debe frenar el resto de la sincronización.
          if (remoteUpdated > localUpdated) {
            // La nube manda: se adoptan sus valores y no queda nada por subir.
            if (snap?.exists) applyRemoteSettings(snap.data().values ?? {}, remoteUpdated);
            dirty.delete(key);
            madeProgress = true;
          } else if (remoteUpdated < localUpdated) {
            // P22: si la escritura FALLA, la clave NO sale de la cola: el
            // cambio queda visiblemente «sin subir», nunca se pierde en
            // silencio fingiendo que sincronizó.
            try {
              await withWriteTimeout(ref.set({ values, updatedAt: localUpdated }, { merge: true }));
              dirty.delete(key);
              if (DB.pushFails) delete DB.pushFails[key];
              madeProgress = true;
            } catch (e) {
              // v29: v28 DESCARTABA la clave en silencio ante un
              // permission-denied (fingía subido lo que la nube jamás
              // aceptó: para Directora/Coordinadora/Maestra este
              // documento es SOLO de la Administradora según las
              // reglas). Ahora cuenta como cualquier escritura: a los
              // 3 rechazos entra en cuarentena con su error real.
              cloud.lastPushError = "Ajustes: " + errText(e);
              if (fatalPush(e)) pushAbort = true;
              if (notePushFailure(key, { code: errCode(e), message: e?.message ?? "", collection: "ajustes", docId: "general" })) madeProgress = true;
            }
          } else {
            dirty.delete(key);
            madeProgress = true;
          }
          continue;
        }
        if (key === "calendarCategories:all") {
          const ref = cloud.fs.collection("categorias").doc("lista");
          try {
            await withWriteTimeout(ref.set({ names: DB.tables.calendarCategories.map((c) => c.name), updatedAt: nowMs() }, { merge: true }));
            dirty.delete(key);
            if (DB.pushFails) delete DB.pushFails[key];
            madeProgress = true;
          } catch (e) {
            cloud.lastPushError = "Categorías: " + errText(e);
            if (fatalPush(e)) pushAbort = true;
            if (notePushFailure(key, { code: errCode(e), message: e?.message ?? "", collection: "categorias", docId: "lista" })) madeProgress = true;
          }
          continue;
        }
        if (key === "studentMaterials:all") {
          for (const r of DB.tables.studentMaterials) dirty.add(`studentMaterials:${r.studentId}`);
          dirty.delete(key);
          madeProgress = true;
          continue;
        }
        if (key.startsWith("del:")) {
          const [, table, idStr] = key.split(":");
          const map = mapFor(table);
          const tomb = idStr.startsWith("u")
            ? DB.tombstones.find((t) => t.table === table && t.uid === idStr.slice(1))
            : DB.tombstones.find((t) => t.table === table && String(t.id) === idStr);
          // mge-v22 (blindaje): un equipo en MODO EJEMPLO es local y
          // mudo contra un sistema que ya tuvo su carga real: ninguna
          // tumba suya sin sello (ni expresa ni de ejemplo) sale de
          // este equipo — salvo las condenas de choque («clash»), cuyo
          // documento ganador existe en la nube por construcción y son
          // el motor de la convergencia entre generaciones. La clave
          // se descarta y queda constancia en el diagnóstico
          // (cloudSync.shield).
          if (tomb && !tomb.explicit && tomb.ex !== 1 && tomb.via !== "clash" && getSettingsMap()["example_mode"] === "1") {
            noteShield("mutedDeletes", key);
            dirty.delete(key);
            madeProgress = true;
            continue;
          }
          let resolved = true;
          let quarantinedDel = false;
          if (map && tomb) {
            const docId = tomb.docId ?? null;
            if (docId) {
              const ref = cloud.fs.collection(map.col).doc(docId);
              const writeTomb = async () => {
                const snap = await withWriteTimeout(ref.get(), 15000);
                // mge-v22: el sello «explicit» viaja EN el documento: es
                // lo único que autoriza a otro equipo a obedecer esta
                // tumba contra un estudiante/maestra que no sea de
                // ejemplo (ver la guarda en mergeRemoteDoc).
                if (snap?.exists) await withWriteTimeout(ref.set({ _deleted: true, updatedAt: tomb.updatedAt, ...(tomb.explicit ? { explicit: true } : {}) }, { merge: true }), 15000);
              };
              try { await withWriteTimeout(writeTomb()); }
              catch (e) {
                if (isPermissionError(e)) {
                  // I-2: un borrado RECHAZADO POR MARCA (la nube guarda
                  // algo más nuevo y las reglas lo protegen) NO se
                  // descarta como resuelto: la tumba se re-sella con
                  // marca fresca y se reintenta una vez; si aun así no
                  // entra, la clave SE QUEDA en la cola y el error queda
                  // visible — el registro no resucita en silencio.
                  try {
                    const snap = await withWriteTimeout(ref.get(), 15000).catch(() => null);
                    if (!snap?.exists || snap.data()?._deleted) { /* ya no está: resuelto */ }
                    else { tomb.updatedAt = nowMs(); await writeTomb(); }
                  } catch (e2) {
                    resolved = false;
                    cloud.lastPushError = "Borrado: " + errText(e2);
                    // v29: el re-sello fallido cuenta con su código
                    // real hacia la cuarentena, sea el código que sea
                    // (v28 solo contaba permission-denied y por eso la
                    // cuarentena nunca apareció en vivo).
                    if (notePushFailure(key, { code: errCode(e2), message: e2?.message ?? "", collection: map.col, docId })) { resolved = true; quarantinedDel = true; }
                  }
                }
                else {
                  resolved = false;
                  cloud.lastPushError = "Borrado: " + errText(e);
                  if (notePushFailure(key, { code: errCode(e), message: e?.message ?? "", collection: map.col, docId })) { resolved = true; quarantinedDel = true; }
                }
              }
              // R-3: el espejo público del estudiante cae con él.
              if (resolved && table === "students") {
                try {
                  const pref = cloud.fs.collection("estudiantesPublicos").doc(docId);
                  const psnap = await pref.get();
                  if (psnap?.exists) await pref.set({ _deleted: true, updatedAt: tomb.updatedAt }, { merge: true });
                } catch { /* el espejo se reintenta en la próxima sincronización */ }
              }
            }
          }
          if (resolved) {
            dirty.delete(key); madeProgress = true;
            // I-2: la tumba ya confirmada en la nube se poda de la
            // foto local (antes crecían sin límite dentro de la base).
            // v28: una tumba en CUARENTENA conserva su tumba: el
            // borrado sigue debiéndose y se reintenta al entrar.
            if (tomb && !quarantinedDel) { const ti = DB.tombstones.indexOf(tomb); if (ti !== -1) DB.tombstones.splice(ti, 1); }
          }
          continue;
        }
        const [table, idStr] = key.split(":");
        const map = mapFor(table);
        if (!map) { dirty.delete(key); continue; }
        let row = null;
        if (idStr.startsWith("u")) row = DB.tables[table].find((r) => r.uid === idStr.slice(1)) ?? null;
        else if (map.table === "studentMaterials") row = DB.tables.studentMaterials.find((r) => String(r.studentId) === idStr) ?? null;
        else if (map.findBy && (map.table === "attendance" || map.table === "monthStatus" || map.table === "teacherEnrollments" || map.table === "grades")) {
          row = DB.tables[table].find((r) => String(map.keyOf(r)) === idStr) ?? null;
          // markDirty guardó el id numérico; para estas tablas se busca también por id.
          if (!row) row = findRow(table, Number(idStr));
        } else row = findRow(table, Number(idStr));
        if (!row) { dirty.delete(key); continue; }
        const ref = cloud.fs.collection(map.col).doc(map.docId(row));
        const snap = await withWriteTimeout(ref.get(), 15000).catch(() => null);
        const remoteUpdated = snap?.exists ? (snap.data().updatedAt ?? 0) : 0;
        if (remoteUpdated > (row.updatedAt ?? 0)) {
          // La nube tiene algo MÁS NUEVO: el dato viejo de este equipo NO lo pisa.
          mergeRemoteDoc(map, ref.id, snap.data());
          dirty.delete(key);
          continue;
        }
        // Sin conflicto detectado (la nube no guarda nada más nuevo
        // que esta fila): la escritura se acumula en el LOTE de
        // Firestore (arreglo 4) o, sin lotes disponibles, va por la
        // vía individual. El espejo público viaja en el mismo lote.
        const en = { key, table, map, row, ref };
        if (batch) {
          batch.set(ref, { ...map.fields(row), updatedAt: row.updatedAt ?? nowMs() });
          batchOps += 1;
          if (map.table === "students" && (cloud.lastRole === "Administradora" || cloud.lastRole === "Directora")) {
            batch.set(cloud.fs.collection("estudiantesPublicos").doc(map.docId(row)), { ...STUDENTS_PUBLIC_MAP.fields(row), updatedAt: row.updatedAt ?? nowMs() });
            batchOps += 1;
          }
          staged.push(en);
          if (batchOps >= 480) await flushBatch();
        } else {
          if (await pushOneRow(en)) madeProgress = true;
          if (["local-timeout", "unavailable", "deadline-exceeded"].some((c) => (cloud.lastPushError ?? "").includes(`[${c}]`))) pushAbort = true;
        }
      }
      await flushBatch();
    } finally {
      cloud.pushing = false;
      pruneTombstones();
      scheduleSave();
      if (dirty.size === 0) {
        cloud.lastPushAt = nowMs(); pushStalled = false;
        // v28 (D1): cola vacía pero con cuarentena NO es «todo subió»:
        // el aviso honesto se queda visible.
        cloud.lastPushError = (DB.quarantined && Object.keys(DB.quarantined).length > 0)
          ? "Hay cambios en cuarentena en este equipo: la nube los rechaza de forma permanente. Siguen guardados aquí y se reintentan al entrar."
          : null;
      }
      else {
        const resolved = keys.filter((k) => !dirty.has(k)).length;
        if (resolved === 0 && startSize > PUSH_BRAKE_LIMIT) {
          // FRENO DURO (arreglo 5): una pasada entera sobre una cola
          // grande sin resolver NI UNA clave es la firma del trabajo
          // reciclado (o de la cuota agotada): la subida automática
          // se detiene en vez de quemar la cuota reintentando, y el
          // aviso queda visible. Se rearma en la próxima entrada.
          pushStalled = true;
          cloud.lastPushError = pushBrakeMessage(dirty.size);
        } else {
          const hasNew = [...dirty].some((k) => !keys.includes(k));
          schedulePush(pushAbort ? 15000 : (madeProgress || hasNew ? 400 : 15000));
        }
      }
    }
  }
  window.addEventListener("online", () => {
    schedulePush();
    // Al volver la conexión, la nube vuelve a mandar: se baja lo nuevo y se
    // sube lo pendiente (en conflicto gana el cambio más reciente).
    if (cloud.mode === "cloud" && cloud.sessionActiva && cloud.lastUser) {
      void afterLoginSync(cloud.lastUser, cloud.lastRole ?? parseArr(cloud.lastUser.roles)[0]);
    } else if (cloud.mode === "cloud" && !cloud.sessionActiva) {
      // P22: la sesión restaurada aún no reanudó la nube (p. ej. la app se
      // abrió sin conexión): al volver el internet se reanuda ahora.
      const sess = DB?.tables.sessions[DB.tables.sessions.length - 1];
      const u = sess && !sess.cloudless ? findRow("users", sess.userId) : null;
      if (u?.uid) void resumeCloudSession(u, sess.activeRole);
    }
  });
  // P18: respaldo del tiempo real — los oyentes de Firestore avisan al
  // instante; si alguno falló (red parpadeante, equipo dormido), esta
  // bajada periódica y el regreso a primer plano ponen el equipo al día
  // SIN recargar la página. La fusión nunca pisa un formulario abierto:
  // solo actualiza los datos guardados (gana el cambio más reciente).
  setInterval(() => {
    if (cloud.mode === "cloud" && cloud.sessionActiva && cloud.lastUser && navigator.onLine) {
      const role = cloud.lastRole ?? parseArr(cloud.lastUser.roles)[0];
      void pullAll(role, teacherRecordForUser(cloud.lastUser.id)).catch(() => {});
      // P22: también se reintenta SUBIR lo pendiente (antes este respaldo
      // solo bajaba: una subida fallida quedaba olvidada).
      void pushDirty();
    }
  }, 30000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (cloud.mode === "cloud" && cloud.sessionActiva && cloud.lastUser) {
      const role = cloud.lastRole ?? parseArr(cloud.lastUser.roles)[0];
      void pullAll(role, teacherRecordForUser(cloud.lastUser.id)).catch(() => {});
      pushStalled = false; // volver al frente también rearma el freno
      void pushDirty();
    }
  });

  // ------------------------------------------------------------------ cuentas: modo local
  async function localRegister(args) {
    ensureSeed();
    // A-1: si esta copia ESPERA nube (la página la anuncia) pero la
    // configuración no cargó, no hay forma de comprobar si el sistema
    // ya tiene su fundadora: el registro se bloquea con su mensaje en
    // vez de caer al «sistema vacío» de un equipo nuevo.
    if (typeof window !== "undefined" && window.MGE_CLOUD_EXPECTED && !cloudConfigured()) {
      throw new Error("No se pudo comprobar la nube: la configuración de conexión no cargó en este equipo. Revisa tu conexión, cierra la app y vuelve a abrirla antes de crear una cuenta.");
    }
    const username = normUsername(args.username);
    if (DB.tables.users.some((u) => u.username === username)) throw new Error("Ese usuario ya existe. Elige otro.");
    // P21: la fundadora LOCAL solo nace cuando NO hay nube configurada
    // (el sistema es este equipo). Con nube configurada pero sin poder
    // comprobarla (sin internet al abrir), la cuenta nace «pendiente de
    // aprobación» como todas: jamás una fundadora a ciegas.
    const founder = DB.tables.users.length === 0 && !cloudConfigured();
    if (!founder) {
      const counts = activeRoleCounts();
      if (roleFull(counts, args.role)) throw new Error(roleFullMessage(args.role));
    }
    const salt = newSalt();
    const hash = await hashPassword(args.password, salt);
    const finalRole = founder ? "Administradora" : args.role;
    const user = insertRow("users", {
      username, passwordHash: hash, salt, name: args.name,
      roles: JSON.stringify([finalRole]), status: founder ? "activa" : "pendiente",
      teacherPick: !founder && args.role === "Maestra" && args.teacher ? JSON.stringify(args.teacher) : null,
      mustChangePassword: 0, createdAt: nowMs(), uid: null,
    });
    if (!founder) return { pending: true, session: null, recoveryCodes: null };
    linkStaffMemberByName(user.id, args.name);
    // P2: la fundadora recibe su juego de códigos de recuperación UNA sola
    // vez en esta respuesta (en el equipo quedan solo las huellas).
    const recoveryCodes = await generateRecoverySetLocal(user.id, user.username);
    return { pending: false, session: makeSession(user, finalRole), recoveryCodes };
  }
  async function localLogin(args) {
    ensureSeed();
    // Freno B4: mientras dura el bloqueo no se cuentan más intentos (para
    // no extenderlo solo); el contador se reinicia con un ingreso correcto.
    assertNotLocked(args.username);
    const user = DB.tables.users.find((u) => u.username === normUsername(args.username));
    if (!user) {
      recordFailedLogin(normUsername(args.username), false);
      throw new Error("Usuario o contraseña incorrectos.");
    }
    if (!(await verifyPassword(args.password, user.salt, user.passwordHash))) {
      recordFailedLogin(normUsername(args.username), true);
      throw new Error("Usuario o contraseña incorrectos.");
    }
    if (user.status === "pendiente") {
      throw new Error("Tu cuenta está pendiente de aprobación: la administradora o la directora deben aprobarla antes de que puedas entrar.");
    }
    clearFailedLogin(user.username);
    const roles = [...new Set(parseArr(user.roles))];
    if (roles.length === 0) throw new Error("Tu cuenta no tiene rol asignado. Habla con la administradora.");
    if (roles.length > 1 && !args.role) {
      return {
        token: null, needsRoleChoice: true, roles,
        user: { id: user.id, name: user.name, username: user.username, roles, activeRole: null, mustChangePassword: user.mustChangePassword === 1 },
      };
    }
    if (args.role && !roles.includes(args.role)) {
      throw new Error("Ese rol no está asignado a tu cuenta. Habla con la administradora.");
    }
    return makeSession(user, args.role ?? roles[0]);
  }

  // ------------------------------------------------------------------ cuentas: unificación local ↔ nube
  const PENDING_MSG = "Tu cuenta está pendiente de aprobación: la administradora o la directora deben aprobarla antes de que puedas entrar.";
  // Respuesta de sesión compartida (elección de rol incluida), igual que en
  // el ingreso local: sirve para el ingreso en la nube, el de respaldo sin
  // conexión y el que sigue a una migración.
  function buildSessionResponse(localUser, args) {
    const roles = [...new Set(parseArr(localUser.roles))];
    if (roles.length === 0) throw new Error("Tu cuenta no tiene rol asignado. Habla con la administradora.");
    if (roles.length > 1 && !args.role) {
      return {
        token: null, needsRoleChoice: true, roles,
        user: { id: localUser.id, name: localUser.name, username: localUser.username, roles, activeRole: null, mustChangePassword: localUser.mustChangePassword === 1 },
      };
    }
    if (args.role && !roles.includes(args.role)) {
      throw new Error("Ese rol no está asignado a tu cuenta. Habla con la administradora.");
    }
    return makeSession(localUser, args.role ?? roles[0]);
  }
  // Tras un ingreso en la nube verificado, la huella (SHA-256 con sal) de la
  // contraseña recién escrita queda SOLO en este equipo: es lo que permite
  // seguir entrando aquí sin conexión. Nunca se guarda en texto plano.
  async function cacheLocalCredential(user, password) {
    try {
      const salt = newSalt();
      user.salt = salt;
      user.passwordHash = await hashPassword(password, salt);
      persistDbNow();
    } catch { /* el respaldo sin conexión es opcional */ }
  }
  // Ingreso de respaldo SIN conexión: solo sirve para una cuenta que ya
  // entró alguna vez en ESTE equipo (tiene huella local guardada).
  async function tryOfflineLogin(args) {
    const username = normUsername(args.username);
    fuseLocalUserDuplicates(username);
    // mge-v36: puede coexistir una fila espejo sin huella (bajada de
    // la nube) junto a la fila de este equipo con su huella: se
    // prueba cada fila del usuario, no solo la primera.
    let user = null;
    for (const cand of DB.tables.users.filter((u) => u.username === username)) {
      if (!cand.passwordHash || !cand.salt) continue;
      if (await verifyPassword(args.password, cand.salt, cand.passwordHash)) { user = cand; break; }
    }
    if (!user) return null;
    if (user.status === "pendiente") throw new Error(PENDING_MSG);
    clearFailedLogin(user.username);
    const session = buildSessionResponse(user, args);
    if (session.token) {
      const sessRow = DB.tables.sessions.find((s) => s.token === session.token);
      if (sessRow) sessRow.cloudless = 1; // sin sesión de Firebase: no se toca la nube hasta volver la conexión
    }
    return session;
  }
  // Migración de una cuenta que SOLO existe en este equipo a la nube.
  // La contraseña ya se validó contra la huella local en cloudLogin; aquí se
  // usa la contraseña recién escrita SOLO para crear su cuenta de Firebase
  // Auth (que la guarda con su propia huella): jamás viaja ni se guarda en
  // texto plano, y el estado y los roles se conservan tal cual.
  async function migrateLocalAccount(localUser, args) {
    const username = localUser.username;
    const roles = parseArr(localUser.roles);
    const isAdmin = roles.includes("Administradora");
    let founder = false;
    if (isAdmin) {
      // Solo migra como Administradora si la nube aún no tiene la suya
      // (es la fundadora de este equipo y la nube está vacía: tope 1).
      try {
        // v29: anónimo solo con el hueco de Auth vacío (no reemplaza
        // a la cuenta real de nadie); la migración crea la cuenta
        // real enseguida y el anónimo queda sustituido por ella.
        if (!cloud.auth.currentUser) { try { await cloud.auth.signInAnonymously(); } catch { /* noop */ } }
        const f = await cloud.fs.collection("ajustes").doc("fundacion").get();
        founder = !f.exists;
      } catch { founder = false; }
      if (!founder) {
        // v30 (MANDATO 3): la anónima de la comprobación no se queda
        // estacionada cuando la migración no procede.
        await evictParkedAnonymous();
        throw new Error("Tu cuenta local es de Administradora, pero la nube ya tiene su Administradora. Habla con ella para entrar desde la nube.");
      }
    }
    let cred;
    try {
      cred = await cloud.auth.createUserWithEmailAndPassword(emailFor(username), args.password);
    } catch (e) {
      if (e && e.code === "auth/email-already-in-use") return null; // ya existe en la nube: no es una migración
      throw new Error("No se pudo vincular tu cuenta con la nube. Revisa tu conexión e inténtalo de nuevo.");
    }
    const uid = cred.user.uid;
    const teacherRec = teacherRecordForUser(localUser.id);
    const profile = {
      nombre: localUser.name, username,
      // mge-v36 (P2): migrar a una nube ya fundada nace «pendiente»
      // aunque en su equipo estuviera activa (la autoasignación
      // activa con «migrada» ya no existe en las reglas); aprueba la
      // administradora o la directora. Fundadora en nube vacía: activa.
      estado: founder ? "activa" : "pendiente",
      roles,
      teacherPick: localUser.teacherPick ?? null,
      mustChangePassword: localUser.mustChangePassword === 1,
      ...(roles.includes("Maestra") ? profileScopeFields(teacherRec) : { grupos: [], asignaturas: [], gruposTitular: [] }),
      createdAt: localUser.createdAt ?? nowMs(), updatedAt: nowMs(),
      migrada: true,
    };
    try {
      await writeProfile(uid, profile);
    } catch {
      try { await cred.user.delete(); } catch { /* noop */ }
      throw new Error("No se pudo vincular tu cuenta con la nube. Inténtalo de nuevo.");
    }
    if (founder) {
      try { await withWriteTimeout(cloud.fs.collection("ajustes").doc("fundacion").set({ uid, createdAt: nowMs() }), 15000); } catch { /* noop */ }
    }
    updateRow("users", localUser.id, { uid, ...(founder ? {} : { status: "pendiente" }) });
    const updated = findRow("users", localUser.id) ?? localUser;
    if (profile.estado === "pendiente") {
      try { await cloud.auth.signOut(); } catch { /* noop */ }
      throw new Error("Tu cuenta se vinculó con la nube y quedó pendiente de aprobación: la administradora o la directora deben aprobarla antes de que puedas entrar.");
    }
    clearFailedLogin(username);
    const vMig = await activateCloudSession(updated, args.role ?? roles[0]);
    const session = buildSessionResponse(updated, args);
    if (!vMig.ok && session.token) {
      const sessRow = DB.tables.sessions.find((x) => x.token === session.token);
      if (sessRow) sessRow.cloudless = 1;
    }
    if (vMig.ok) void afterLoginSync(updated, args.role ?? roles[0]);
    return session;
  }

  // ------------------------------------------------------------------ cuentas: modo nube (Firebase Auth)
  async function cloudRegister(args) {
    ensureSeed();
    const username = normUsername(args.username);
    const localDup = DB.tables.users.find((u) => u.username === username);
    if (localDup && !localDup.uid) {
      throw new Error("Ese usuario ya existe en este equipo. Entra con tu contraseña y tu cuenta se vinculará a la nube.");
    }
    if (localDup && localDup.uid) throw new Error("Ese usuario ya existe. Elige otro.");
    let cred;
    try {
      cred = await cloud.auth.createUserWithEmailAndPassword(emailFor(username), args.password);
    } catch (e) {
      if (e && e.code === "auth/email-already-in-use") throw new Error("Ese usuario ya existe. Elige otro.");
      if (e && e.code === "auth/weak-password") throw new Error("La contraseña debe tener al menos 6 caracteres.");
      throw new Error("No se pudo crear la cuenta. Revisa tu conexión e inténtalo de nuevo.");
    }
    const uid = cred.user.uid;
    // ¿Fundadora? M-6 (consolidación 29-11-2026): ya no basta LEER que el
    // marcador no existe — dos equipos registrándose a la vez leían lo
    // mismo y nacían DOS Administradoras. Ahora el marcador se RECLAMA
    // con create(): la regla de la nube solo deja crearlo si aún no
    // existe, así que en la carrera gana exactamente uno; el otro sigue
    // el camino normal de «pendiente de aprobación». Las reglas aceptan
    // la ficha fundadora cuando el marcador reclamado lleva su uid.
    let founder = false;
    {
      const fRef = cloud.fs.collection("ajustes").doc("fundacion");
      let f = null;
      try {
        f = await fRef.get();
      } catch {
        // A-1: la fundación SOLO nace con la nube POSITIVAMENTE
        // confirmada vacía. Si la comprobación falla (red, permisos,
        // SDK), el registro se BLOQUEA con su mensaje claro — jamás se
        // sigue «como si» el sistema estuviera vacío ni se deja una
        // cuenta huérfana a medio crear.
        try { await cred.user.delete(); } catch { /* noop */ }
        throw new Error("No se pudo comprobar la nube para crear tu cuenta. Revisa tu conexión a internet e inténtalo de nuevo.");
      }
      if (!f.exists) {
        try { await fRef.create({ uid, createdAt: nowMs() }); founder = true; }
        catch { founder = false; /* otro equipo ganó la reclamación */ }
      }
    }
    const base = {
      nombre: args.name, username, estado: founder ? "activa" : "pendiente",
      roles: [founder ? "Administradora" : args.role],
      teacherPick: !founder && args.role === "Maestra" && args.teacher ? JSON.stringify(args.teacher) : null,
      mustChangePassword: false, grupos: [], asignaturas: [], gruposTitular: [], createdAt: nowMs(), updatedAt: nowMs(),
    };
    try {
      await cloud.fs.collection("usuarios").doc(uid).set(base);
    } catch {
      // Las reglas rechazan autoasignarse Administradora fuera de la
      // fundación: esa cuenta ya tiene su administradora (tope 1).
      try { await cred.user.delete(); } catch { /* noop */ }
      throw new Error(roleFullMessage("Administradora"));
    }
    const localUser = profileToLocalUser(uid, base);
    if (founder) {
      // El marcador ajustes/fundacion YA quedó creado por la reclamación
      // de arriba (create si no existe): no se vuelve a escribir aquí.
      linkStaffMemberByName(localUser.id, args.name);
      const vReg = await activateCloudSession(localUser, "Administradora");
      // P2: juego de códigos de la fundadora — huellas en este equipo y en
      // su documento «credenciales» (nunca texto plano); el texto plano se
      // devuelve UNA sola vez en esta respuesta.
      const recoveryCodes = await generateRecoverySetLocal(localUser.id, username);
      if (vReg.ok) {
        await pushRecoveryToDoc(username, localUser.id);
        // R-1/A-2: los canjes del juego (direccionados por la huella de
        // cada código) son lo que permite canjearlos en una instalación
        // limpia, sin leer «credenciales» y sin espejo local previo.
        await pushRecoveryCanjes(username, localUser, recoveryCodes);
        void afterLoginSync(localUser, "Administradora");
      } else {
        DB.recoverySyncPending = username;
        scheduleSave();
      }
      return { pending: false, session: makeSession(localUser, "Administradora"), recoveryCodes };
    }
    try { await cloud.auth.signOut(); } catch { /* noop */ }
    return { pending: true, session: null, recoveryCodes: null };
  }
  async function afterLoginSync(localUser, role) {
    cloud.lastUser = localUser;
    cloud.lastRole = role;
    // mge-v34: red de seguridad — sin identidad probada para ESTA
    // cuenta y rol no se baja, no se sube, no se autocura el marcador
    // ni se anota «sin-confirmar»: todo eso era la ráfaga del
    // incidente. La causa ya quedó en el Diagnóstico al activar.
    if (cloud.mode === "cloud") {
      const au = cloud.auth?.currentUser;
      if (!cloud.sessionActiva || cloud.verifiedUid !== au?.uid || (localUser?.uid && au?.uid !== localUser.uid)) {
        const v = await activateCloudSession(localUser, role);
        if (!v.ok) return;
      }
    }
    // mge-v36 (P7): la administradora en sesión probada sella la
    // versión mínima de recuperación en el marcador. Un equipo que
    // siga en una versión vieja verá «actualiza antes de canjear»
    // en vez de gastar un código con el procedimiento anterior.
    if (cloud.mode === "cloud" && role === "Administradora"
      && cloud.sessionActiva && cloud.verifiedUid === cloud.auth?.currentUser?.uid
      && DB.minVersionStamped !== APP_VERSION) {
      try {
        const fRef = cloud.fs.collection("ajustes").doc("fundacion");
        const f = await withWriteTimeout(fRef.get(), 15000);
        if (f.exists && appVersionNum(f.data().minAppVersion) < appVersionNum(APP_VERSION)) {
          await withWriteTimeout(fRef.set({ minAppVersion: APP_VERSION }, { merge: true }), 15000);
        }
        if (f.exists) { DB.minVersionStamped = APP_VERSION; scheduleSave(); }
      } catch { /* la próxima entrada lo reintenta */ }
    }
    pushStalled = false; // el freno duro se rearma en cada entrada
    // v28 (D1): las claves en cuarentena se reintentan UNA vez por
    // entrada (si el rechazo era por las reglas y ya se corrigieron,
    // la cola se cura sola; si no, vuelven a cuarentena sin bloquear).
    if (quarantineArmed) { quarantineArmed = false; requeueQuarantined(); }
    try {
      const teacherRec = teacherRecordForUser(localUser.id);
      const clashesBeforePull = mergeClashSeen;
      await pullAll(role, teacherRec);
      subscribeCloud(role, teacherRec);
      await pushDirty();
      // C-2: MIGRACIÓN ÚNICA de identidad (solo la Administradora, una
      // vez por equipo, y solo cuando este equipo ya adoptó la nube
      // alguna vez — nunca sobre los datos de ejemplo sin sincronizar):
      // cada registro sin uid recibe el suyo, su documento LEGADO de
      // docId numérico queda marcado borrado en la nube y el registro
      // se sube bajo su docId-uid. Desde ahí, ningún equipo puede pisar
      // el documento de otro por compartir número.
      try {
        // LIMPIEZA REANUDABLE (mge-v13): hasta v12, el progreso de la
        // limpieza solo se marcaba al FINAL (la bandera se ponía tras
        // vaciar la cola entera) y cada paso derivaba su trabajo SOLO
        // de la tabla local: una recarga a mitad reconstruía el
        // conjunto completo de operaciones (en vivo: 729 → recarga →
        // 808) y las subidas ya hechas se repetían. Ahora:
        //   · la cola de subida PERSISTE en la foto guardada (ver
        //     persistDb/initDb): lo completado no resucita y lo
        //     pendiente no se pierde;
        //   · cada paso deriva su trabajo contra una FOTO DE LA NUBE:
        //     solo se encola lo que la nube aún no refleja (documento
        //     legado vivo, documento-uid ausente o más viejo);
        //   · la bandera de cada paso se guarda al terminar su
        //     DERIVACIÓN, no su drenaje: el trabajo vive en la cola
        //     persistida y se completa aunque la app se cierre.
        // Si una foto no se pudo bajar (sin red), ese paso NO se marca
        // y se reintenta en la próxima entrada: re-derivarlo es seguro
        // porque la derivación es contra el estado, no contra la hora.
        const pushTombstoneOnce = (table, id, docId) => {
          if (!DB.tombstones.some((t) => t.table === table && t.docId === docId)) {
            DB.tombstones.push({ table, id, docId, uid: null, updatedAt: nowMs() });
          }
        };
        if (role === "Administradora" && getSettingsMap()["cloud_synced_once"] === "1"
          && !getFlag("mge_uid_migrated_v1")) {
          // ANTES de asignar identidades nuevas: bajada COMPLETA (sin
          // marca de agua) de las colecciones con uid, quedándose con
          // la foto. Si otro equipo ya migró estos registros, sus
          // documentos-uid se adoptan en la fusión y aquí ya no queda
          // nada que migrar; asignar un uid nuevo sin mirar era la
          // DOBLE identidad (el mismo registro con un uid por equipo,
          // duplicándose en cada cruce).
          const snaps = new Map();
          let snapsOk = true;
          for (const map of CLOUD_MAP) {
            if (!UID_TABLES.has(map.table)) continue;
            const res = await pullCollection(map, null, true, true).catch(() => null);
            if (res?.docs) snaps.set(map.table, res.docs);
            else snapsOk = false;
          }
          let migrated = 0;
          for (const map of CLOUD_MAP) {
            if (!UID_TABLES.has(map.table)) continue;
            const snap = snaps.get(map.table);
            for (const row of DB.tables[map.table]) {
              const legacyDocId = map.table === "payments" ? `p${row.id}`
                : map.table === "moraPayments" ? `m${row.id}`
                : map.table === "paymentApplications" ? `a${row.id}`
                : String(row.id);
              if (!row.uid) {
                // S-1: antes de acuñar, se busca en la FOTO de la nube
                // un documento con la misma CLAVE NATURAL (otro equipo
                // ya le dio identidad a este mismo registro) y se
                // ADOPTA su uid. Si nadie lo tiene, estudiantes y
                // maestras reciben el uid DETERMINISTA de su contenido:
                // cualquier otro equipo que migre el mismo registro
                // acuña EL MISMO uid y la nube converge a un documento.
                // (Acuñar al azar por equipo era la raíz de los 236.)
                let adoptedUid = null;
                if (map.naturalKey && snap) {
                  for (const docData of snap.values()) {
                    if (docData && !docData._deleted && docData.uid && map.naturalKey(docData) === map.naturalKey(row)) { adoptedUid = docData.uid; break; }
                  }
                }
                row.uid = adoptedUid ?? naturalUidFor(map.table, row) ?? crypto.randomUUID();
                // El cambio de identidad ES un cambio: lleva marca NUEVA.
                // Con la marca vieja, el documento migrado quedaba por
                // debajo de la marca de agua de los demás equipos y su
                // bajada incremental no lo veía JAMÁS — el registro solo
                // existía como tumba del alias y el otro equipo lo perdía.
                row.updatedAt = nowMs();
                pushTombstoneOnce(map.table, row.id, legacyDocId);
                dirty.add(`del:${map.table}:${row.id}`);
                markDirty(map.table, row.id);
                migrated += 1;
                continue;
              }
              // La fila YA tiene uid (la migró este equipo antes de una
              // recarga, o la adoptó de otro): solo falta lo que la
              // nube aún no refleja — condenar el legado si sigue vivo
              // y (re)subir el documento-uid si falta o va más viejo.
              // Lo que la nube ya tiene NO se re-encola: ese era el
              // trabajo que la recarga reconstruía desde cero.
              if (snap && legacyDocId !== map.docId(row)) {
                const legacy = snap.get(legacyDocId);
                if (legacy && !legacy._deleted) {
                  pushTombstoneOnce(map.table, row.id, legacyDocId);
                  dirty.add(`del:${map.table}:${row.id}`);
                }
                const uidDoc = snap.get(map.docId(row));
                if (!uidDoc || uidDoc._deleted || (uidDoc.updatedAt ?? 0) < (row.updatedAt ?? 0)) {
                  markDirty(map.table, row.id);
                }
              }
            }
          }
          if (migrated > 0) scheduleSave();
          // La bandera certifica la DERIVACIÓN (qué falta ya está en la
          // cola persistida), no el drenaje: se guarda ahora.
          if (snapsOk) setFlag("mge_uid_migrated_v1");
        }
        // Paso de las tablas HIJAS (una vez por equipo): sus documentos
        // se nombraban con el número LOCAL del estudiante; ahora se
        // nombran con su uid. Se condena el documento legado de cada
        // fila cuyo estudiante ya tiene uid y la fila se republica bajo
        // su docId nuevo — sin esto, la nube guardaba dos copias de
        // cada asistencia/nota/material (una por numeración) para
        // siempre. La derivación es contra la FOTO de cada colección:
        // el legado ya condenado y el documento-uid ya publicado no
        // se re-encolan tras una recarga (el fallo de v12: este paso
        // miraba solo la tabla local y lo re-derivaba TODO).
        if (role === "Administradora" && getSettingsMap()["cloud_synced_once"] === "1"
          && !getFlag("mge_child_migrated_v1")) {
          const legacyChildDocId = (table, row) => table === "attendance" ? `${row.studentId}__${row.date}`
            : table === "monthStatus" ? `${row.studentId}__${row.year}__${row.month}`
            : table === "grades" ? `${row.studentId}__${row.subject}__${row.period}`
            : `${row.studentId}`;
          const childSnaps = new Map();
          let childSnapsOk = true;
          for (const map of CLOUD_MAP) {
            if (!["attendance", "monthStatus", "grades", "studentMaterials"].includes(map.table)) continue;
            try {
              const snap = await withWriteTimeout(cloud.fs.collection(map.col).get(), 20000);
              const m = new Map();
              for (const d of snap.docs) m.set(d.id, d.data());
              childSnaps.set(map.table, m);
            } catch { childSnapsOk = false; /* sin red: esta tabla se deriva en la próxima entrada */ }
          }
          let childMoved = 0;
          for (const map of CLOUD_MAP) {
            if (!["attendance", "monthStatus", "grades", "studentMaterials"].includes(map.table)) continue;
            const snap = childSnaps.get(map.table);
            if (!snap) continue;
            for (const row of DB.tables[map.table]) {
              if (!studentUidOf(row.studentId)) continue;
              const legacyDocId = legacyChildDocId(map.table, row);
              const newDocId = map.docId(row);
              if (legacyDocId === newDocId) continue;
              const tombId = map.table === "studentMaterials" ? row.studentId : row.id;
              const legacy = snap.get(legacyDocId);
              if (legacy && !legacy._deleted) {
                pushTombstoneOnce(map.table, tombId, legacyDocId);
                dirty.add(`del:${map.table}:${tombId}`);
                childMoved += 1;
              }
              const uidDoc = snap.get(newDocId);
              if (!uidDoc || uidDoc._deleted || (uidDoc.updatedAt ?? 0) < (row.updatedAt ?? 0)) {
                markDirty(map.table, map.table === "studentMaterials" ? row.studentId : row.id);
                childMoved += 1;
              }
            }
          }
          if (childMoved > 0) scheduleSave();
          if (childSnapsOk) setFlag("mge_child_migrated_v1");
        }
        // DEDUPLICACIÓN DE BLOQUES DE HORARIO (una vez por equipo): el
        // bucle viejo dejó bloques IDÉNTICOS repetidos bajo dos
        // identidades (mismo grupo, día, hora, asignatura y maestra:
        // indistinguibles en cualquier vista y un conflicto falso por
        // pareja). Se conserva el más reciente de cada contenido y los
        // demás se borran con su tumba, como cualquier borrado: la
        // nube y los demás equipos convergen al mismo conjunto.
        if (role === "Administradora" && getSettingsMap()["cloud_synced_once"] === "1"
          && !getFlag("mge_sched_dedup_v1")) {
          const blockKey = (e) => [e.grade, e.section, e.tanda, e.weekday, e.startMin, e.endMin, e.subject, e.teacherName ?? "", e.room ?? "", e.unavailable === 1 ? 1 : 0].join("|");
          const keeper = new Map();
          for (const e of DB.tables.scheduleEntries) {
            const k = blockKey(e);
            const cur = keeper.get(k);
            if (!cur || (e.updatedAt ?? 0) > (cur.updatedAt ?? 0)
              || ((e.updatedAt ?? 0) === (cur.updatedAt ?? 0) && !!e.uid && !cur.uid)) keeper.set(k, e);
          }
          let deduped = 0;
          for (const e of [...DB.tables.scheduleEntries]) {
            if (keeper.get(blockKey(e)) !== e) { deleteRow("scheduleEntries", e.id); deduped += 1; }
          }
          if (deduped > 0) scheduleSave();
          setFlag("mge_sched_dedup_v1");
        }
        // PASADA DE DEDUPLICACIÓN POR CONTENIDO (S-1): colapsa las
        // copias del mismo estudiante/maestra que la era de las
        // identidades paralelas dejó conviviendo (en los datos
        // actuales: 236 → 127 estudiantes, 23 → 12 maestras),
        // conservando el registro más completo/reciente, re-apuntando
        // sus datos hijos y dejando tumbas de las copias perdedoras
        // para que no resuciten.
        // ARREGLO 3 (mge-v19): la pasada v1 era de UN SOLO USO por
        // equipo — su bandera se ponía al terminar la DERIVACIÓN, no
        // el drenaje, así que si el empuje de sus tumbas nunca se
        // completó (cuota, cierres, refrescos), la pasada no se repetía
        // JAMÁS y la nube conservaba los perdedores vivos para
        // siempre (en el teléfono de la dueña la bandera se puso con
        // v17). Ahora la pasada es REPETIBLE e IDEMPOTENTE, con
        // bandera versionada nueva: corre en cada entrada SOLO si la
        // bajada completa de ESTA entrada vio perdedores vivos en la
        // nube (choques de identidad contados por la fusión) o si la
        // bandera v2 aún no existe en este equipo. Reutiliza el mismo
        // colapso con re-apunte de hijos de v17/v18, y sus tumbas
        // entran en la cola con la prioridad máxima del empuje
        // (arreglo 4: las claves «del:» van AL FRENTE).
        if (role === "Administradora" && getSettingsMap()["cloud_synced_once"] === "1"
          && (!getFlag("mge_content_dedup_v2") || mergeClashSeen > clashesBeforePull)) {
          const cs = dedupByNaturalKey("students", true);
          const ct = dedupByNaturalKey("teachers", true);
          if (cs + ct > 0) scheduleSave();
          setFlag("mge_content_dedup_v2");
          // La bandera v1 queda también puesta: su trabajo es el de
          // esta misma pasada y ningún equipo debe re-derivarlo por
          // la vía vieja.
          if (!getFlag("mge_content_dedup_v1")) setFlag("mge_content_dedup_v1");
        }
        void pushDirty();
      } catch { /* la migración se reintenta en la próxima entrada */ }
      // PASADA CORRECTIVA DE GEMELOS DE CARGA (mge-v23): los gemelos
      // que la deduplicación por clave natural no puede ver (fecha de
      // ingreso completada en una copia, o dos filas locales con el
      // mismo uid tras una carga sobre un sistema dañado) se funden
      // aquí, hasta quedar en cero. Sin gemelos es un no-op barato
      // sobre la tabla local.
      // mge-v27: corre tras la bajada inicial en CUALQUIER sesión y
      // con CUALQUIER rol — antes solo corría para la Administradora y
      // la primera maestra o coordinadora que estrenaba un equipo veía
      // los datos duplicados (Matrícula 253, eventos ×2) hasta que la
      // Administradora entraba en ese mismo equipo.
      try {
        const fused = fuseStudentTwins();
        if (fused > 0) { scheduleSave(); void pushDirty(); }
      } catch { /* la pasada se reintenta en la próxima entrada */ }
      // PASADA CORRECTIVA DE GEMELOS DE ACTIVIDADES (mge-v24): las
      // actividades sembradas/restauradas en dos equipos convivían
      // duplicadas en el Calendario y los recordatorios; se funden
      // aquí, hasta quedar en cero (y la espuria «Próximos» se
      // retira). Sin duplicados es un no-op barato sobre la tabla
      // local. mge-v27: también con cualquier rol, como la de arriba.
      try {
        const fusedEv = fuseEventTwins();
        if (fusedEv > 0) { scheduleSave(); void pushDirty(); }
      } catch { /* la pasada se reintenta en la próxima entrada */ }
      // PASADA CORRECTIVA DE GEMELOS DE BLOQUES (mge-v27): la fusión
      // de entrada cubre por fin también el horario — los bloques
      // gemelos por contenido (scheduleDupKey) se funden tras la
      // bajada inicial con cualquier rol, para que ningún equipo
      // estrene con bloques repetidos en la misma celda ni cargas
      // imposibles.
      try {
        const fusedSched = fuseScheduleTwins();
        if (fusedSched > 0) { scheduleSave(); void pushDirty(); }
      } catch { /* la pasada se reintenta en la próxima entrada */ }
      // LIMPIEZA DE HUÉRFANOS (mge-v21): tras la bajada completa y la
      // deduplicación, la tabla de estudiantes de este equipo ya es
      // la foto fiel — todo registro hijo sin estudiante dueño (los
      // restos de ejemplo del «#124») se retira local y se tumba en
      // la nube. Solo la Administradora (como la deduplicación): es
      // idempotente y corre en cada entrada hasta quedar limpia.
      try {
        if (role === "Administradora") {
          const orphans = sweepOrphanChildren();
          if (orphans > 0) { scheduleSave(); void pushDirty(); }
        }
      } catch { /* la pasada se reintenta en la próxima entrada */ }
      // mge-v34: revocación de canjes «app» de contraseñas anteriores
      // (la administradora lista y retira los obsoletos).
      if (role === "Administradora" && cloud.verifiedUid === cloud.auth?.currentUser?.uid) { try { await cleanupStaleAppCanjes(); } catch { /* la próxima entrada */ } }
      // P22: AUTOCURACIÓN del marcador de fundación. El marcador
      // ajustes/fundacion solo se escribía al crear la fundadora y con el
      // error tragado: si esa escritura falló una vez, la nube quedaba
      // SIN marcador para siempre y un equipo nuevo volvía a ofrecer la
      // «cuenta fundadora». Si la sesión activa es de la Administradora,
      // el marcador tiene que existir: se crea si falta.
      try {
        if (parseArr(localUser.roles).includes("Administradora") && localUser.uid
          && cloud.verifiedUid === cloud.auth?.currentUser?.uid) {
          const fRef = cloud.fs.collection("ajustes").doc("fundacion");
          const fSnap = await withWriteTimeout(fRef.get(), 15000);
          if (!fSnap.exists) await withWriteTimeout(fRef.set({ uid: localUser.uid, createdAt: nowMs() }), 15000);
        }
      } catch (e) { noteSyncDiag({ via: "fundacion", collection: "ajustes", docId: "fundacion", code: errCode(e), message: e?.message ?? "" }); }
      // A-2: AUTO-SANACIÓN del juego de códigos en la nube en cada
      // ingreso correcto de la administradora: si este equipo guarda las
      // huellas del juego vigente, el arreglo «recovery» de su documento
      // «credenciales» se repone tal cual — un empuje fallido al generar
      // los códigos queda reparado solo, sin que ella haga nada.
      try {
        if (parseArr(localUser.roles).includes("Administradora")
          && cloud.verifiedUid === cloud.auth?.currentUser?.uid) {
          // mge-v34: si el juego nació solo en este equipo, se confirma
          // entero (huellas + canjes).
          // mge-v35: si no, manda el juego del papel de la nube: se
          // baja su espejo y su conteo real, aunque este equipo no
          // guardara huellas o guardara un juego sombra divergido.
          let okRec;
          if (DB.recoverySyncPending === localUser.username) {
            okRec = await syncRecoverySetToCloud(localUser);
          } else {
            const left = await refreshRecoveryMirror(localUser);
            okRec = left !== null
              || await pushRecoveryToDoc(localUser.username, localUser.id, true);
          }
          if (!okRec) noteSyncDiag({ via: "recuperacion", collection: "credenciales", docId: localUser.username, code: "sin-confirmar", message: "El juego de códigos no se confirmó en la nube en esta entrada." });
        }
      } catch (e) { noteSyncDiag({ via: "recuperacion", collection: "credenciales", docId: localUser.username, code: errCode(e), message: e?.message ?? "" }); }
    } catch { /* la sincronización se reintenta sola */ }
  }
  // P22 — LA causa del «no es tiempo real» en la app instalada: la nube
  // solo se activaba (cloud.sessionActiva = true) durante un inicio de
  // sesión FRESCO dentro de la misma carga de página. Al reabrir la app
  // con la sesión guardada (30 días), sessionInfo devolvía la sesión local
  // sin reactivar NADA: sin oyentes, sin bajada y con pushDirty()
  // retornando en silencio — el equipo quedaba sordo hasta un nuevo
  // login completo. resumeCloudSession reanuda la nube desde la sesión
  // restaurada: espera al usuario persistido de Firebase Auth, confirma
  // que es la misma cuenta, baja su ficha y, si está activa, enciende la
  // sincronización completa (bajada + oyentes + subida de pendientes).
  function waitAuthUser(timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (u) => { if (!done) { done = true; resolve(u); } };
      const timer = setTimeout(() => finish(cloud.auth?.currentUser ?? null), timeoutMs);
      try {
        const unsub = cloud.auth.onAuthStateChanged((u) => {
          clearTimeout(timer);
          try { unsub(); } catch { /* noop */ }
          finish(u);
        });
      } catch { /* sin SDK: el temporizador resuelve con currentUser */ }
    });
  }
  async function resumeCloudSession(localUser, role) {
    if (cloud.mode !== "cloud" || !cloud.auth || !cloud.fs || !localUser?.uid) {
      cloud.lastResume = { ok: false, reason: "sin-sesion-local-de-nube", code: null, at: nowMs() };
      return false;
    }
    // mge-v34: ya activa Y probada para esta identidad: nada que hacer.
    if (cloud.sessionActiva && cloud.verifiedUid === localUser.uid
      && cloud.auth.currentUser?.uid === localUser.uid) return true;
    if (cloud.resumePromise) return cloud.resumePromise;
    cloud.resumePromise = (async () => {
      // v29: cada salida anota su MOTIVO real en cloud.lastResume —
      // el restablecimiento y el diagnóstico lo dicen tal cual, en
      // vez del genérico «no se pudo conectar» que moría al instante
      // sin explicar nada (auditoría 2026-12-05).
      const fail = (reason, code = null, e = null, message = null) => {
        cloud.sessionActiva = false;
        cloud.verifiedUid = null;
        cloud.activationCause = { reason, code: code ?? reason, message: message ?? e?.message ?? reason };
        cloud.lastResume = { ok: false, reason, code, at: nowMs() };
        noteSyncDiag({ via: "resume", collection: "usuarios", docId: localUser.uid ?? "", code: code ?? reason, message: message ?? e?.message ?? reason });
        return false;
      };
      try {
        const au = await waitAuthUser(6000);
        // Una sesión ANÓNIMA persistida (la dejaban los canjes y las
        // comprobaciones de fundación) OCUPA el hueco de Auth: se
        // cierra y se anota el motivo — la entrada real la repone.
        if (au?.isAnonymous) {
          try { await cloud.auth.signOut(); } catch { /* noop */ }
          return fail("sesion-anonima-ocupando-auth", null, null,
            "Una firma temporal ocupaba el acceso de este equipo y ya se cerró: vuelve a entrar con tu cuenta para sincronizar.");
        }
        if (!au) return fail("sin-usuario-en-firebase-auth", null, null,
          "Este equipo no tiene sesión de Firebase Auth (venció o se cerró): la sincronización está apagada hasta volver a entrar.");
        if (au.uid !== localUser.uid) return fail("firebase-auth-es-de-otra-cuenta", null, null,
          "La sesión de Firebase Auth de este equipo es de otra identidad: la sincronización está apagada hasta volver a entrar con tu cuenta.");
        let prof = null;
        try { prof = await fetchProfile(au.uid); } catch (e) { return fail("error-al-leer-la-ficha", errCode(e), e); }
        if (!prof) return fail("la-cuenta-ya-no-existe-en-la-nube", null, null,
          "Esta identidad ya no tiene ficha en la nube (la cuenta se movió a otra identidad): la sincronización está apagada.");
        const fresh = profileToLocalUser(au.uid, prof.data);
        if (prof.data.estado !== "activa") return fail("la-ficha-sigue-pendiente-de-aprobacion", null, null,
          "Tu cuenta sigue pendiente de aprobación en la nube: la sincronización está apagada.");
        // mge-v34: reanudar exige la sonda de escritura aceptada.
        const v = await activateCloudSession(fresh, role ?? parseArr(fresh.roles)[0]);
        if (!v.ok) return false;
        // La sincronización completa corre EN SEGUNDO PLANO (arreglo
        // de arranque mge-v11): la cuenta ya quedó validada arriba.
        void afterLoginSync(fresh, role ?? parseArr(fresh.roles)[0]);
        return true;
      } catch (e) { return fail("error-inesperado-al-reanudar", errCode(e), e); }
      finally { cloud.resumePromise = null; }
    })();
    return cloud.resumePromise;
  }
  async function cloudLogin(args) {
    ensureSeed();
    // Freno B4 también en la nube: el bloqueo es por usuario en este
    // equipo y se revisa antes de tocar Firebase.
    assertNotLocked(args.username);
    const username = normUsername(args.username);
    let authErrorCode = null;
    let cred = null;
    try {
      cred = await cloud.auth.signInWithEmailAndPassword(emailFor(username), args.password);
    } catch (e) { authErrorCode = e?.code ?? null; }
    let credProf = null;
    if (cred?.user) {
      credProf = await fetchProfile(cred.user.uid).catch(() => null);
      if (!credProf) {
        // mge-v34: Auth aceptó una identidad cuya ficha ya no existe
        // (la cuenta se movió a la gemela). No es un «incorrectos» a
        // secas: se sigue por la gemela/canje/local, que acreditan la
        // identidad vigente o rechazan la clave anterior en llano.
        try { await cloud.auth.signOut(); } catch { /* noop */ }
        authErrorCode = "auth/invalid-credential";
        cred = null;
      }
    }
    if (cred?.user) {
      const prof = credProf;
      // mge-v33 (todas las cuentas): Firebase Auth puede aceptar una
      // contraseña YA OBSOLETA — la de antes de una provisional, cuya
      // identidad vieja quedó atrás al poner la clave nueva en la
      // gemela. Esa entrada no debe resucitar la cuenta vieja: se
      // detiene diciendo qué contraseña usar.
      {
        let credDoc = null;
        try {
          const cs = await withWriteTimeout(cloud.fs.collection("credenciales").doc(username).get(), 15000);
          credDoc = cs.exists ? cs.data() : null;
        } catch { /* sin lectura: manda la ficha */ }
        if (credDoc?.provHash || credDoc?.mustChange === true) {
          try { await cloud.auth.signOut(); } catch { /* noop */ }
          recordFailedLogin(username, true);
          throw new Error(credDoc?.provHash
            ? "Tu contraseña anterior ya no sirve: la administradora te puso una provisional. Entra con la provisional y crea tu contraseña nueva."
            : "Esa contraseña ya no es la vigente: se pidió un cambio obligatorio de contraseña. Entra con la contraseña nueva; si eres la administradora y no la recuerdas, canjea un código del papel.");
        }
        if (credDoc && ((credDoc.uid && credDoc.uid !== cred.user.uid)
          || (credDoc.mustChange === false && credDoc.credentialMode === "app" && !credDoc.provHash))) {
          // Si la clave escrita ES la vigente de la gemela (p. ej. la
          // puso igual que la anterior), la gemela manda: se entra
          // por ella y no se rechaza a la persona correcta.
          const staleUid = cred.user.uid;
          try { await cloud.auth.signOut(); } catch { /* noop */ }
          const localRow = DB.tables.users.find((u) => u.username === username)
            ?? profileToLocalUser(staleUid, prof.data);
          const twinUser = await tryRefoundSignIn(username, args.password, localRow);
          if (twinUser) {
            const sessionT = buildSessionResponse(twinUser, args);
            if (sessionT.token && cloud.verifiedUid === twinUser.uid) void afterLoginSync(twinUser, args.role ?? parseArr(twinUser.roles)[0]);
            return sessionT;
          }
          // mge-v36: equipo DIVERGIDO de la fundadora (marcador en
          // otra identidad y la huella local aún es la de esta
          // clave): entra SOLO local, NO activa, con la causa en el
          // Diagnóstico — determinista, igual que la vía de canje.
          // Tras el rescate la fila rota y esta clave ya no entra.
          if (parseArr(localRow?.roles ?? []).includes("Administradora")
            && localRow?.passwordHash && localRow?.salt
            && (await verifyPassword(args.password, localRow.salt, localRow.passwordHash))) {
            const marker = await founderMarkerUid();
            if (marker && marker !== staleUid) {
              const offline = await tryOfflineLogin(args);
              if (offline) {
                DB.authDiag = { diverged: true, at: nowMs(), code: "marcador-en-otra-identidad" };
                cloud.activationCause = {
                  reason: "marcador-en-otra-identidad", code: "marcador-en-otra-identidad",
                  message: "Este equipo quedó divergido: la fundación de la nube vive en otra identidad (otro equipo ya se re-fundó). La sincronización está apagada hasta reconectar con el procedimiento de rescate.",
                };
                scheduleSave();
                return offline;
              }
            }
          }
          recordFailedLogin(username, true);
          throw new Error("Esa contraseña ya no es la vigente. Entra con la contraseña nueva que pusiste; si no la recuerdas, pide a la administradora una provisional.");
        }
      }
      const localUser = profileToLocalUser(cred.user.uid, prof.data);
      if (prof.data.estado === "pendiente") {
        try { await cloud.auth.signOut(); } catch { /* noop */ }
        throw new Error(PENDING_MSG);
      }
      const roles = [...new Set(parseArr(localUser.roles))];
      if (roles.length === 0) throw new Error("Tu cuenta no tiene rol asignado. Habla con la administradora.");
      if (args.role && !roles.includes(args.role)) {
        throw new Error("Ese rol no está asignado a tu cuenta. Habla con la administradora.");
      }
      const role = args.role ?? roles[0];
      // mge-v34: «activa» solo con la sonda aceptada. Si la identidad
      // ya no es la vigente (marcador en otra, ficha sin el rol, la
      // nube rechaza la escritura), la sesión entra SOLO local con la
      // causa en el Diagnóstico — jamás la falsa activa.
      const vAuth = await activateCloudSession(localUser, role);
      if (vAuth.ok) {
        if (DB.authDiag) { DB.authDiag = null; scheduleSave(); }
        await cacheLocalCredential(localUser, args.password);
        void ensureAppCanjeStamped(localUser, args.password);
      }
      clearFailedLogin(username);
      if (roles.length > 1 && !args.role) {
        return {
          token: null, needsRoleChoice: true, roles,
          user: { id: localUser.id, name: localUser.name, username: localUser.username, roles, activeRole: null, mustChangePassword: localUser.mustChangePassword === 1 },
        };
      }
      const session = makeSession(localUser, role);
      if (!vAuth.ok) {
        const sessRow = DB.tables.sessions.find((x) => x.token === session.token);
        if (sessRow) sessRow.cloudless = 1;
        scheduleSave();
      } else {
        void afterLoginSync(localUser, role);
      }
      return session;
    }
    // mge-v33: si la cuenta existe en este equipo y Auth rechazó
    // la clave en el correo original, se prueba DIRECTO en la cuenta
    // gemela re-fundada con la clave escrita: firmar ahí ES la prueba,
    // y el equipo converge aunque falte el canje «app» (p. ej. tras
    // una rotación que no lo dejó). Si la gemela no acepta, se sigue
    // con el respaldo de siempre (canje/local) sin contar doble fallo.
    if (authErrorCode === "auth/wrong-password" || authErrorCode === "auth/invalid-credential"
      || authErrorCode === "auth/user-not-found") {
      const localAdmin = DB.tables.users.find(
        (u) => u.username === username && u.status === "activa",
      ) ?? null;
      if (localAdmin) {
        const refoundedUser = await tryRefoundSignIn(username, args.password, localAdmin);
        if (refoundedUser) {
          const sessionR = buildSessionResponse(refoundedUser, args);
          if (sessionR.token && cloud.verifiedUid === refoundedUser.uid) void afterLoginSync(refoundedUser, args.role ?? parseArr(refoundedUser.roles)[0]);
          return sessionR;
        }
      }
    }
    // Respaldo: contraseña provisional o clave de la app (R-1: vía
    // CANJES, sin leer «credenciales» — su lectura quedó cerrada). Cada
    // secreto vive en un documento direccionado por su propia huella:
    // la provisional se quema al usarse; la clave de la app se reutiliza
    // hasta que la persona la cambia. La sesión entra SOLO en este
    // equipo (sin la sesión de Firebase Auth de la persona, la nube no
    // se toca hasta restablecerla). El espejo local se crea desde el
    // canje si este equipo aún no lo tiene.
    let createdAnonForCanje = false;
    try {
      // v29 (CAUSA RAÍZ del secuestro definitivo): la guarda de v28
      // («sin anónimo si el equipo guarda cuentas de la nube») dejó
      // SIN SALIDA a toda cuenta cuya contraseña de Firebase Auth
      // divergió de la del equipo (pasa SIEMPRE que la clave se
      // cambia en una sesión de canje/provisional: la de Auth no se
      // toca): el ingreso real fallaba por contraseña, el canje no
      // podía ni LEERSE (las reglas de «canjes» exigen estar firmado
      // y el anónimo estaba prohibido) y la entrada caía al respaldo
      // local «sin nube» PARA SIEMPRE — sin subir, sin bajar, con el
      // restablecimiento muriendo al instante y las aprobaciones
      // rechazadas por la nube disfrazadas de «revisa tu conexión».
      // El anónimo SOLO se crea si el hueco de Auth está VACÍO (no
      // reemplaza a ninguna cuenta real) y se CIERRA al terminar el
      // intento si la sesión resultante quedó sin nube, para que no
      // vuelva a ocupar el hueco (eso era el secuestro original).
      if (!cloud.auth.currentUser) {
        try { await cloud.auth.signInAnonymously(); createdAnonForCanje = !!cloud.auth.currentUser?.isAnonymous; } catch { /* noop */ }
      }
      if (cloud.auth.currentUser) {
        const tryCanje = async (kind) => {
          const ref = cloud.fs.collection("canjes").doc(await canjeIdFor(kind, username, args.password));
          const snap = await withWriteTimeout(ref.get(), 15000);
          if (!snap.exists) return null;
          const c = snap.data();
          if (c.username !== username || c.kind !== kind) return null;
          if (kind === "prov" && c.usedAt) return null;
          return { data: c, id: ref.id, ref };
        };
        let canje = await tryCanje("prov");
        let canjeKind = canje ? "prov" : null;
        if (!canje) { canje = await tryCanje("app"); canjeKind = canje ? "app" : null; }
        // mge-v34: vigencia del canje ANTES de quemar/entrar. La clave
        // anterior de una cuenta rescatada seguía entrando por su
        // canje «app» viejo en el equipo ya usado (PC, 2026-12-10):
        // si la fila local ya rotó (otro uid y otra huella), o la
        // ficha de ese uid ya no existe/no es la vigente, ese canje
        // es de la contraseña anterior y se rechaza en llano. El
        // equipo divergido cuya fila local AÚN es esa identidad con
        // esa huella sigue entrando solo local (NO activa), como v33.
        if (canje) {
          const localRow0 = fuseLocalUserDuplicates(username)
            ?? DB.tables.users.find((u) => u.username === username) ?? null;
          const hashMatches = !!(localRow0?.passwordHash && localRow0?.salt
            && (await verifyPassword(args.password, localRow0.salt, localRow0.passwordHash)));
          const sameUid = !!(localRow0?.uid && canje.data.uid && localRow0.uid === canje.data.uid);
          let rejectMsg = null;
          if (canjeKind === "app" && localRow0?.mustChangePassword === 1
            && !hashMatches && (canje.data.updatedAt ?? canje.data.createdAt ?? 0) < (localRow0.updatedAt ?? 0) - 1000) {
            // Canje anterior al cambio obligatorio pedido: es la clave
            // vieja. El canje de la clave puesta DESPUÉS (aunque la
            // foto local aún diga mustChange) sí es la vigente.
            rejectMsg = "Esa contraseña ya no es la vigente: se pidió un cambio obligatorio de contraseña. Entra con la contraseña nueva o con la provisional que te dio la administradora.";
          } else if (canjeKind === "app" && localRow0 && !sameUid && !hashMatches) {
            rejectMsg = "Esa contraseña ya no es la vigente: cambió en este equipo o en otro. Entra con tu contraseña nueva; si no la recuerdas, pide a la administradora una provisional.";
          } else if (!(canjeKind === "app" && sameUid && hashMatches)) {
            // La ficha solo la leen la propia cuenta y gestión: con la
            // firma temporal un permission-denied NO prueba que la
            // ficha no exista (provisional legítima, v33-6). Solo un
            // «no existe» legible o una ficha contraria rechazan.
            let profC = null;
            let profUnknown = false;
            if (canje.data.uid) {
              try { profC = await fetchProfile(canje.data.uid); }
              catch (e) { profUnknown = errCode(e) === "permission-denied"; }
            }
            if (!profUnknown && (!profC || profC.data.estado !== "activa" || profC.data.username !== username)) {
              rejectMsg = canjeKind === "prov"
                ? "Esa provisional ya no es la vigente. Pide a la administradora una provisional nueva."
                : "Esa contraseña ya no es la vigente: la cuenta se movió a otra identidad. Entra con tu contraseña nueva; si no la recuerdas, pide a la administradora una provisional.";
            } else if (canjeKind === "app" && parseArr(localRow0?.roles ?? canje.data.roles).includes("Administradora")) {
              const marker = await founderMarkerUid();
              if (marker && canje.data.uid && marker !== canje.data.uid && !sameUid) {
                rejectMsg = "Esa contraseña ya no es la vigente: la fundación de la nube vive en otra identidad. Entra con tu contraseña nueva; si no la recuerdas, canjea un código del papel.";
              }
            }
          }
          if (rejectMsg) {
            const err = new Error(rejectMsg);
            err.canjeReject = true;
            throw err;
          }
          // mge-v36 (P3): la provisional NO se quema al entrar — es
          // la prueba preexistente del puente y debe sobrevivir a un
          // intento que no cruza, igual que el código del papel. Se
          // quema recién cuando el puente cruza (o la administradora
          // la reemite y la limpieza retira las viejas). Si la
          // persona abandona y vuelve, entra con la misma.
        }
        if (canje) {
          let localUser = DB.tables.users.find((u) => u.username === username) ?? null;
          if (!localUser && canje.data.uid) {
            const prof = await fetchProfile(canje.data.uid).catch(() => null);
            localUser = prof ? profileToLocalUser(canje.data.uid, prof.data) : null;
          }
          if (!localUser && canje.data.uid) {
            localUser = insertRow("users", {
              username, name: canje.data.name ?? username,
              roles: JSON.stringify(canje.data.roles ?? []), status: "activa",
              teacherPick: null, mustChangePassword: canjeKind === "prov" ? 1 : 0,
              createdAt: nowMs(), uid: canje.data.uid, passwordHash: "", salt: "",
            });
            dirty.delete(`users:${localUser.id}`);
            scheduleSave();
          }
          // mge-v33: el espejo local puede venir atrasado («pendiente»
          // de cuando se registró) aunque la cuenta ya está activa en
          // la nube: el canje — creado por la administradora o por la
          // propia cuenta activa — lo acredita si el uid coincide. Sin
          // esto la provisional se quemaba y la entrada fallaba.
          if (localUser && localUser.status !== "activa" && canje.data.uid && localUser.uid === canje.data.uid) {
            localUser.status = "activa";
            if (Array.isArray(canje.data.roles) && canje.data.roles.length) {
              localUser.roles = JSON.stringify(canje.data.roles);
            }
            scheduleSave();
          }
          if (localUser && localUser.status === "activa") {
            clearFailedLogin(username);
            const roles = [...new Set(parseArr(localUser.roles))];
            if (roles.length > 1 && !args.role) {
              await evictParkedAnonymous();
              return {
                token: null, needsRoleChoice: true, roles,
                user: { id: localUser.id, name: localUser.name, username: localUser.username, roles, activeRole: null, mustChangePassword: true },
              };
            }
            if (args.role && !roles.includes(args.role)) throw new Error("Ese rol no está asignado a tu cuenta. Habla con la administradora.");
            const role = args.role ?? roles[0];
            // v29: entrar por el canje «app» tras un rechazo de
            // contraseña de Auth significa que la clave de la app
            // cambió en una sesión SIN nube y la de Firebase Auth
            // quedó siendo OTRA: la sesión entra, pero sin
            // sincronizar, y el diagnóstico lo registra con su código
            // (era la causa raíz del atasco definitivo: v28 ni
            // siquiera dejaba LEER el canje en estos equipos).
            if (canjeKind === "app" && (authErrorCode === "auth/wrong-password" || authErrorCode === "auth/invalid-credential")) {
              DB.authDiag = { diverged: true, at: nowMs(), code: authErrorCode };
              noteSyncDiag({ via: "login", collection: "usuarios", docId: localUser.uid ?? "", code: authErrorCode, message: "Entrada por canje de la app: la contraseña de Firebase Auth es otra; sesión local sin nube." });
              scheduleSave();
            }
            // v30: si la cuenta es la Administradora y ya se RE-FUNDÓ
            // (su identidad de nube vive en el correo gemelo «.f»), la
            // misma contraseña que el canje acaba de acreditar entra
            // TAMBIÉN en la gemela: la sesión es REAL de nube desde el
            // primer momento, no «sin nube». Si la gemela no existe o
            // no acepta la clave, se sigue con la sesión de canje de
            // siempre.
            if (canjeKind === "app") {
              const refoundedUser = await tryRefoundSignIn(username, args.password, localUser, canje.data.authEmail ?? null);
              if (refoundedUser) {
                const sessionR = makeSession(refoundedUser, role);
                if (cloud.verifiedUid === refoundedUser.uid) void afterLoginSync(refoundedUser, role);
                return sessionR;
              }
              // La clave acreditada por el canje es la vigente: su
              // huella local se actualiza y la anterior muere aquí.
              await cacheLocalCredential(localUser, args.password);
            }
            const session = makeSession({ ...localUser, mustChangePassword: canjeKind === "prov" ? 1 : localUser.mustChangePassword }, role);
            const sessRow = DB.tables.sessions.find((s) => s.token === session.token);
            if (sessRow) { sessRow.cloudless = 1; sessRow.canjeId = canje.id; sessRow.canjeKind = canjeKind; }
            // v30 (MANDATO 3): la anónima que leyó el canje NO se
            // queda estacionada: la sesión resultante es «sin nube» y
            // el hueco de Auth queda VACÍO al terminar el intento (en
            // la v29 esta salida temprana la dejaba ocupando el hueco:
            // era el «sesión anónima ocupando Auth» del equipo real).
            await evictParkedAnonymous();
            return session;
          }
        }
      }
    } catch (e) {
      if (e?.canjeReject) {
        await evictParkedAnonymous();
        recordFailedLogin(username, true);
        throw e;
      }
      /* se cae a la migración o al error genérico */
    }
    // v30 (MANDATO 3): se desaloja la anónima creada para el canje Y
    // también una que ya viniera estacionada de un intento anterior —
    // la v29 solo cerraba la que ella misma había creado.
    void createdAnonForCanje;
    await evictParkedAnonymous();
    // C-3: la clave de la app fijada tras un canje de provisional vive en
    // la huella LOCAL de este equipo (las reglas ya no dejan escribirla
    // en «credenciales» desde fuera de la cuenta): si la cuenta es de la
    // nube (tiene uid) y la huella local coincide, entra «sin nube» por
    // la misma vía que la entrada sin conexión. Las cuentas solo-locales
    // NO pasan por aquí: siguen su camino de migración de abajo.
    fuseLocalUserDuplicates(username);
    let cloudAcct = null;
    for (const cand of DB.tables.users.filter((u) => u.username === username && u.uid)) {
      if (cand.passwordHash && cand.salt
        && (await verifyPassword(args.password, cand.salt, cand.passwordHash))) { cloudAcct = cand; break; }
    }
    if (cloudAcct) {
      // v30: la huella local acreditó la contraseña; si la cuenta es
      // la Administradora RE-FUNDADA, la misma clave entra en su
      // cuenta gemela de la nube y la sesión es REAL, no «sin nube».
      const refoundedUser = await tryRefoundSignIn(username, args.password, cloudAcct);
      if (refoundedUser) {
        const sessionR = buildSessionResponse(refoundedUser, args);
        if (sessionR.token && cloud.verifiedUid === refoundedUser.uid) void afterLoginSync(refoundedUser, args.role ?? parseArr(refoundedUser.roles)[0]);
        return sessionR;
      }
      // mge-v33 (todas las cuentas): si la nube RECHAZÓ esta
      // contraseña y no hay canje «app» que la acredite (ya se buscó
      // arriba), es la clave ANTERIOR de un equipo usado: no entra
      // «sin nube» en silencio con la huella vieja. Se dice en llano
      // qué contraseña usar. Sin conexión (error de red) la entrada
      // local de siempre sigue viva más abajo.
      if (authErrorCode === "auth/wrong-password" || authErrorCode === "auth/invalid-credential") {
        // Excepción fundadora divergida (v33): su fila local aún es la
        // identidad vieja y la huella coincide — entra SOLO local
        // (NO activa, con la causa en el Diagnóstico) para poder ver
        // el procedimiento de rescate. Tras el rescate la fila rota
        // y esta misma clave ya no entra (mge-v34).
        if (parseArr(cloudAcct.roles).includes("Administradora")) {
          const marker = await founderMarkerUid();
          if (marker && marker !== cloudAcct.uid) {
            const offline = await tryOfflineLogin(args);
            if (offline) {
              DB.authDiag = { diverged: true, at: nowMs(), code: authErrorCode };
              cloud.activationCause = {
                reason: "marcador-en-otra-identidad", code: "marcador-en-otra-identidad",
                message: "Este equipo quedó divergido: la fundación de la nube vive en otra identidad (otro equipo ya se re-fundó). La sincronización está apagada hasta reconectar con el procedimiento de rescate.",
              };
              scheduleSave();
              return offline;
            }
          }
        }
        recordFailedLogin(username, true);
        throw new Error("Esa contraseña ya no es la vigente de tu nube (cambió en otro equipo). Entra con tu contraseña nueva; si no la recuerdas, pide a la administradora una provisional.");
      }
      const offline = await tryOfflineLogin(args);
      if (offline) {
        // v29: si Firebase Auth RECHAZÓ esta misma contraseña, la de
        // la nube es OTRA (divergió en un cambio sin nube): la sesión
        // entra SOLO en este equipo y el diagnóstico lo dice con su
        // código, en vez de fingir una sincronización que no existe.
        if (authErrorCode === "auth/wrong-password" || authErrorCode === "auth/invalid-credential") {
          DB.authDiag = { diverged: true, at: nowMs(), code: authErrorCode };
          noteSyncDiag({ via: "login", collection: "usuarios", docId: cloudAcct.uid ?? "", code: authErrorCode, message: "La contraseña de Firebase Auth es otra: sesión local sin nube." });
          scheduleSave();
        }
        return offline;
      }
    }
    // Sin conexión con la nube: respaldo local de este equipo (solo cuentas
    // que ya entraron aquí alguna vez y tienen su huella guardada).
    if (authErrorCode === "auth/network-request-failed"
      || (typeof navigator !== "undefined" && navigator.onLine === false)) {
      const offline = await tryOfflineLogin(args);
      if (offline) return offline;
      throw new Error("Sin conexión: en este equipo solo puedes entrar con una cuenta que ya haya entrado aquí antes.");
    }
    // ¿Cuenta que SOLO existe en este equipo? Si la contraseña coincide con
    // su huella local, se ofrece la migración: se vincula a la nube con su
    // mismo usuario, rol y estado, en vez de un «incorrectos» sin salida.
    fuseLocalUserDuplicates(username);
    const localOnly = DB.tables.users.find(
      (u) => u.username === username && !u.uid && u.passwordHash && u.salt,
    ) ?? null;
    if (localOnly) {
      if (await verifyPassword(args.password, localOnly.salt, localOnly.passwordHash)) {
        const migrated = await migrateLocalAccount(localOnly, args);
        if (migrated) return migrated;
        // migrated === null: ese usuario ya existía en la nube con otra
        // contraseña — cae al error genérico de abajo.
      }
    }
    recordFailedLogin(username, authErrorCode === "auth/wrong-password" || authErrorCode === "auth/invalid-credential");
    // mge-v33: en un equipo YA USADO por esta cuenta, un rechazo de la
    // nube se explica en llano (la clave pudo cambiar en otro equipo);
    // en un equipo nuevo se mantiene el genérico de siempre.
    const usedHere = DB.tables.users.find((u) => u.username === username && u.uid);
    if (usedHere && (authErrorCode === "auth/wrong-password" || authErrorCode === "auth/invalid-credential")) {
      throw new Error("Contraseña incorrecta para tu nube: no es la vigente (pudo cambiar en otro equipo). Entra con tu contraseña nueva; si no la recuerdas, pide a la administradora una provisional.");
    }
    throw new Error("Usuario o contraseña incorrectos.");
  }

  // ── v30: LA SALIDA DE LA DIVERGENCIA — «RE-FUNDACIÓN VERIFICADA» ──
  // LA PARED (demostrada con la evidencia en vivo del 2026-12-05): la
  // contraseña de Firebase Auth de la fundadora divergió el 2026-12-03
  // y NINGÚN cliente puede cambiarla sin conocerla — no hay correo de
  // recuperación (prohibido por diseño), ni consola, ni Admin SDK. La
  // «salida» de la v29 era un consejo («entra con la contraseña de la
  // nube o pon una provisional»): la de la nube no se conoce, y la
  // provisional ni siquiera se puede CREAR sin sesión real (las reglas
  // exigen esAdmin para el canje «prov») — y aunque existiera, entrar
  // con ella produce una sesión «sin nube» cuyo cambio de clave JAMÁS
  // toca Firebase Auth. Por eso la cola nunca drenó.
  //
  // LA SALIDA v30 reutiliza las dos piezas que el sistema ya tiene:
  //   1. El canje «app» — su ID es la huella SHA-256 de la contraseña
  //      VIGENTE de la app: conocerlo EXIGE conocer la contraseña, la
  //      misma que acredita la entrada local de cada día. Crear uno lo
  //      puede cualquier sesión firmada (reglas vigentes).
  //   2. La rama FUNDADORA de «usuarios» — una ficha de Administradora
  //      activa puede nacer si el marcador ajustes/fundacion apunta al
  //      uid que la crea (fundacionMia, reglas vigentes).
  // El puente: la fundadora crea una cuenta NUEVA de Firebase Auth en
  // un correo gemelo derivado de su contraseña nueva (cada clave tiene
  // su gemela: un intento cortado jamás bloquea el siguiente); deja
  // constancia en «refound/{uidViejo}» atada al canje fresco de esa
  // contraseña; el marcador de fundación se mueve
  // a su uid nuevo (ESTE es el único paso que necesita la propuesta de
  // reglas v30: la rama nueva de ajustes/fundacion + la colección
  // refound); su ficha fundadora nace bajo el uid nuevo por la rama de
  // siempre; el equipo adopta el uid nuevo, la sesión de nube queda
  // ACTIVA y la cola drena por la vía normal. La cuenta vieja de Auth
  // queda huérfana e inservible (su ficha se retira) y la contraseña
  // vieja deja de entrar en todas partes.
  // Si las reglas v30 aún no están pegadas en Firebase, el paso del
  // marcador es rechazado: el puente lo dice con su causa exacta, la
  // sesión gemela se cierra (hueco vacío) y el equipo queda EXACTAMENTE
  // como estaba — local, con su cola intacta.
  async function tryRefoundSignIn(username, password, localUser, authEmailHint = null) {
    try {
      // mge-v33 (todas las cuentas): la identidad gemela ya no es
      // solo de la fundadora — cualquier cuenta que cambió su clave
      // tras una provisional vive en su gemela y entra por aquí.
      if (!localUser || localUser.status !== "activa") return null;
      if (cloud.mode !== "cloud" || !cloud.auth || !cloud.fs) return null;
      // mge-v33: se prueba primero el correo Auth vigente que el
      // canje «app» guardó (tras una rotación en sesión activa la
      // gemela conserva el correo derivado de la clave ANTERIOR) y
      // después el correo derivado de esta contraseña.
      const emails = [...new Set([
        authEmailHint,
        await refoundEmailFor(username, password, 0),
        await refoundEmailFor(username, password, 1),
        await refoundEmailFor(username, password, 2),
        await refoundEmailFor(username, password, 3),
        // mge-v35: la derivación nueva anclada a la identidad que
        // este equipo conoce (la anterior al puente).
        await refoundEmailFor(username, password, 4, localUser.uid ?? null),
        await refoundEmailFor(username, password, 5, localUser.uid ?? null),
        await refoundEmailFor(username, password, 6, localUser.uid ?? null),
        await refoundEmailFor(username, password, 7, localUser.uid ?? null),
      ].filter(Boolean))];
      let cred = null;
      let prof = null;
      for (const email of emails) {
        try { cred = await cloud.auth.signInWithEmailAndPassword(email, password); }
        catch { cred = null; continue; }
        if (!cred?.user) { cred = null; continue; }
        prof = await fetchProfile(cred.user.uid).catch(() => null);
        if (prof && prof.data.estado === "activa" && String(prof.data.username ?? "") === username) break;
        try { await cloud.auth.signOut(); } catch { /* noop */ }
        cred = null; prof = null;
      }
      if (!cred?.user || !prof) return null;
      // mge-v34: firmar en la gemela no basta — la identidad debe
      // pasar la sonda (ficha vigente, marcador si es la fundadora,
      // escritura aceptada). Una gemela vieja con ficha activa ya no
      // resucita la clave anterior ni finge «activa».
      const row = fuseLocalUserDuplicates(username)
        ?? DB.tables.users.find((u) => u.username === username) ?? localUser;
      const v = await activateCloudSession(
        { ...(row ?? {}), username, uid: cred.user.uid, roles: row?.roles ?? JSON.stringify(prof.data.roles ?? []) },
        parseArr(row?.roles ?? JSON.stringify(prof.data.roles ?? []))[0]);
      if (!v.ok) {
        try { await cloud.auth.signOut(); } catch { /* noop */ }
        return null;
      }
      if (row && row.uid !== cred.user.uid) { row.uid = cred.user.uid; persistDbNow(); }
      const fresh = profileToLocalUser(cred.user.uid, prof.data);
      if (DB.authDiag) { DB.authDiag = null; scheduleSave(); }
      await cacheLocalCredential(fresh, password);
      void ensureAppCanjeStamped(fresh, password);
      clearFailedLogin(username);
      return fresh;
    } catch { return null; }
  }

  // mge-v36 (P2+P3): EL PUENTE, idempotente y recuperable por pasos.
  // La prueba ya NO es un canje fresco de la contraseña nueva (eso
  // era autofabricable: el hueco de la auditoría §3.9). La prueba es
  // PREEXISTENTE y llega del flujo que la acreditó:
  //   · «rec»  código del papel (creado por la administradora),
  //   · «prov» provisional puesta por la administradora,
  //   · «app»  canje de la contraseña vigente con procedencia.
  // Cada paso VERIFICA antes de escribir y repetir el intento
  // continúa donde quedó: no quema el código (se quema al cruzar),
  // no suma cola fantasma (ningún fallo escribe historial ni filas)
  // y no deja estado parcial nuevo (la adopción local ocurre solo
  // tras la sonda de identidad aceptada). El registro local del
  // intento (DB.bridgeAttempt) guarda paso/prueba para reintentar
  // sin volver a pedir el secreto.
  // Compatibilidad: con las reglas v30 aún publicadas, refound solo
  // acepta canje «app»; si la prueba preexistente es rechazada por
  // eso, se usa UNA vez la vía legada (canje fresco) para no dejar
  // a nadie fuera durante la ventana de publicación. Las reglas v36
  // cierran esa vía en cuanto se publican (el canje fresco a nombre
  // del uid viejo ya no se puede crear ni autoriza nada).
  async function refoundAdminCloudSession(localUser, newPassword, proof = null) {
    const username = localUser.username;
    const oldUid = localUser.uid ?? null;
    const attempt = (DB.bridgeAttempt && DB.bridgeAttempt.username === username
      && DB.bridgeAttempt.oldUid === oldUid) ? DB.bridgeAttempt : null;
    if (!proof && attempt?.proofCanjeId) {
      proof = { canjeId: attempt.proofCanjeId, kind: attempt.proofKind ?? null };
    }
    const saveAttempt = (step, newUid = attempt?.newUid ?? null) => {
      DB.bridgeAttempt = {
        username, oldUid, newUid, step,
        proofCanjeId: proof?.canjeId ?? null, proofKind: proof?.kind ?? null,
        at: nowMs(),
      };
      scheduleSave();
    };
    const fail = (step, code, message) => {
      // mge-v34: la causa del puente que no cruzó queda guardada en
      // este equipo: el Diagnóstico y el «Sin subir» la dicen en
      // llano hasta que la reconexión la resuelva.
      DB.bridgeDiag = { username, step, code: code ?? step, message, at: nowMs() };
      cloud.sessionActiva = false;
      cloud.verifiedUid = null;
      cloud.activationCause = { reason: step, code: code ?? step, message };
      saveAttempt(step);
      noteSyncDiag({ via: "refundacion", collection: "ajustes", docId: "fundacion", code: code ?? step, message });
      return { ok: false, step, code: code ?? null, message };
    };
    if (cloud.mode !== "cloud" || !cloud.fs || !cloud.auth) return fail("sin-nube", null, "Este equipo no está en modo nube.");
    if (!oldUid) return fail("sin-uid", null, "Tu cuenta de este equipo no tiene identidad de nube que re-fundar.");
    // mge-v33 (todas las cuentas): el puente gemelo sirve para
    // CUALQUIER cuenta — es la salida de quien puso su clave nueva
    // tras una provisional (la de Firebase Auth quedó obsoleta y sin
    // esto la sesión quedaba «sin nube» para siempre). Solo la
    // fundadora mueve además el marcador de fundación.
    const isAdmin = parseArr(localUser.roles).includes("Administradora");
    const fundRef = cloud.fs.collection("ajustes").doc("fundacion");
    let emailF = await refoundEmailFor(username, newPassword, 0);
    let newUid = null;
    // mge-v36: la prueba se verifica ANTES de crear ninguna cuenta
    // gemela ni escribir nada: si no es válida, el intento se
    // detiene sin efectos (código intacto, cola intacta).
    let proofValid = false;
    if (!proof?.canjeId) {
      noteSyncDiag({ via: "refundacion", collection: "canjes", docId: "",
        code: "sin-prueba", message: "El puente se intentó sin prueba preexistente (sin código, provisional ni canje «app» sellado en la sesión)." });
    }
    if (proof?.canjeId) {
      try {
        const snap = await withSignedSlot(async () => {
          if (!cloud.auth.currentUser) return null;
          return withWriteTimeout(cloud.fs.collection("canjes").doc(proof.canjeId).get(), 15000);
        });
        if (snap?.exists) {
          const c = snap.data();
          proofValid = c.username === username && !c.usedAt
            && ["rec", "prov", "app"].includes(c.kind)
            && (c.kind === "rec" || !c.uid || c.uid === oldUid);
          if (proofValid && !proof.kind) proof.kind = c.kind;
          if (!proofValid) {
            noteSyncDiag({ via: "refundacion", collection: "canjes", docId: proof.canjeId,
              code: "prueba-no-valida",
              message: `La prueba del puente no validó (kind=${c.kind ?? "?"}, usuario coincide=${c.username === username}, sin usar=${!c.usedAt}, uid coincide=${c.uid === oldUid}).` });
          }
        } else {
          noteSyncDiag({ via: "refundacion", collection: "canjes", docId: proof.canjeId,
            code: "prueba-ausente", message: "La prueba del puente no existe en la nube." });
        }
      } catch (e) {
        proofValid = false;
        noteSyncDiag({ via: "refundacion", collection: "canjes", docId: proof.canjeId,
          code: errCode(e), message: "No se pudo leer la prueba del puente: " + errText(e) });
      }
    }
    // mge-v33 (sin gemelas huérfanas): el marcador se lee ANTES de
    // crear la cuenta gemela. Si ya vive en otra identidad (equipo
    // divergido tras una re-fundación ajena), este puente no puede
    // cruzar: se detiene guiando a la salida correcta SIN crear una
    // cuenta Auth que nadie usará. Única excepción: un intento
    // anterior que ya movió el marcador a ESTA gemela (se firma en
    // ella y se completa el puente).
    const markerBefore = isAdmin ? await founderMarkerUid() : null;
    if (markerBefore && markerBefore !== oldUid) {
      const pending = DB.founderBridgePending;
      for (let variant = 0; variant < 8 && !newUid; variant++) {
        const emailV = await refoundEmailFor(username, newPassword, variant, oldUid);
        try {
          const cred = await cloud.auth.signInWithEmailAndPassword(emailV, newPassword);
          if (cred?.user?.uid === markerBefore
            || (pending && pending.username === username && pending.oldUid === oldUid
              && pending.newUid === markerBefore && cred?.user?.uid === markerBefore)) {
            newUid = cred.user.uid;
            emailF = emailV;
          } else { try { await cloud.auth.signOut(); } catch { /* noop */ } }
        } catch { /* esa variante no existe o no acepta la clave */ }
      }
      if (!newUid) return fail("marcador-ajeno", null, DIVERGED_GUIDANCE);
    }
    // 1) La cuenta GEMELO de Firebase Auth: nace con la contraseña
    //    nueva; si un intento anterior la dejó creada a mitad, se
    //    entra en ella con la MISMA contraseña nueva y se continúa.
    if (!newUid) {
      const profileUsable = async (uid) => {
        const prof = await fetchProfile(uid).catch(() => null);
        if (!prof) return true; // sin ficha: nace sana en el paso 5
        if (String(prof.data.username ?? "") !== username) return false;
        if (prof.data.estado !== "activa") return false;
        if (isAdmin && !(prof.data.roles ?? []).includes("Administradora")) return false;
        return true;
      };
      let lastErr = null;
      for (let variant = 0; variant < 8 && !newUid; variant++) {
        const emailV = await refoundEmailFor(username, newPassword, variant, oldUid);
        let cred = null;
        try {
          cred = await cloud.auth.createUserWithEmailAndPassword(emailV, newPassword);
        } catch (e) {
          if (e?.code === "auth/email-already-in-use") {
            try {
              cred = await cloud.auth.signInWithEmailAndPassword(emailV, newPassword);
            } catch (e2) {
              lastErr = e2;
              try { await cloud.auth.signOut(); } catch { /* noop */ }
              continue; // envenenada con otra clave: siguiente variante
            }
          } else {
            return fail("cuenta-gemela", errCode(e), "No se pudo crear la cuenta nueva de la nube: " + errText(e));
          }
        }
        if (!cred?.user?.uid) continue;
        if (await profileUsable(cred.user.uid)) {
          newUid = cred.user.uid;
          emailF = emailV;
        } else {
          try { await cloud.auth.signOut(); } catch { /* noop */ }
        }
      }
      if (!newUid) {
        return fail("cuenta-gemela", errCode(lastErr),
          "La cuenta nueva de la nube ya existía pero no aceptó la contraseña: inténtalo de nuevo con el procedimiento de rescate (un solo equipo, un código del papel).");
      }
    }
    saveAttempt("gemela", newUid);
    let legacyProofCanjeId = null;
    try {
      // 2) El marcador de fundación (solo fundadora), ya firmado
      //    como la gemela: verificar antes de escribir.
      const fSnap = isAdmin ? await withWriteTimeout(fundRef.get(), 15000) : null;
      const markerUid = fSnap?.exists ? (fSnap.data().uid ?? null) : null;
      if (isAdmin && fSnap?.exists && markerUid !== oldUid && markerUid !== newUid) {
        try { await cloud.auth.signOut(); } catch { /* noop */ }
        return fail("marcador-ajeno", null, DIVERGED_GUIDANCE);
      }
      // 3) LA CONSTANCIA con la prueba preexistente. Si ya existe
      //    idéntica (intento cortado), se reutiliza sin reescribir.
      const writeRefound = async (canjeId) => {
        try {
          const prev = await withWriteTimeout(
            cloud.fs.collection("refound").doc(oldUid).get(), 15000);
          if (prev.exists && prev.data().newUid === newUid
            && prev.data().canjeId === canjeId
            && prev.data().username === username) return true;
        } catch { /* sin lectura: se intenta escribir y manda el error real */ }
        await withWriteTimeout(cloud.fs.collection("refound").doc(oldUid).set({
          newUid, username, canjeId, createdAt: nowMs(), updatedAt: nowMs(),
        }), 15000);
        return true;
      };
      let refoundOk = false;
      if (proofValid) {
        try { refoundOk = await writeRefound(proof.canjeId); }
        catch (e) {
          if (errCode(e) !== "permission-denied") throw e;
          // Reglas anteriores a v36 (refound solo acepta «app») o
          // prueba sin procedencia: vía legada de compatibilidad.
        }
      }
      if (!refoundOk) {
        try {
          legacyProofCanjeId = await canjeIdFor("app", username, newPassword);
          await createCanje("app", username, localUser, newPassword, emailF);
          refoundOk = await writeRefound(legacyProofCanjeId);
        } catch (e) {
          if (isAdmin && markerUid !== newUid) {
            // Sin constancia no hay movimiento de marcador seguro.
            if (errCode(e) === "permission-denied" && proofValid) {
              throw Object.assign(new Error("prueba-rechazada"), { code: "permission-denied", proofRejected: true });
            }
            throw e;
          }
          // No fundadora con reglas anteriores: la constancia era a
          // mejor esfuerzo y la ficha decidía. Con reglas v36 la
          // ficha copia exacta exigirá la constancia y el fallo se
          // dirá ahí, sin quemar la provisional.
          refoundOk = false;
        }
      }
      saveAttempt("constancia", newUid);
      // 4) Marcador de fundación (solo fundadora): crear si nunca
      //    quedó, mover si aún apunta al uid viejo, nada si ya es
      //    de esta gemela (reintento idempotente).
      if (isAdmin) {
        DB.founderBridgePending = { username, oldUid, newUid, at: nowMs() };
        scheduleSave();
      }
      if (isAdmin && !fSnap?.exists) {
        await withWriteTimeout(fundRef.create({ uid: newUid, createdAt: nowMs() }), 15000);
      } else if (isAdmin && markerUid !== newUid) {
        await withWriteTimeout(fundRef.update({ uid: newUid }), 15000);
      }
      saveAttempt("marcador", newUid);
      // 5) La ficha bajo el uid nuevo: reutilizar si ya está sana,
      //    reparar si quedó dañada, crear copia exacta si no existe.
      const existingTwin = await fetchProfile(newUid).catch(() => null);
      if (existingTwin && existingTwin.data.username === username
        && (existingTwin.data.estado !== "activa"
          || (isAdmin && !(existingTwin.data.roles ?? []).includes("Administradora")))) {
        await writeProfile(newUid, {
          estado: "activa",
          roles: isAdmin ? ["Administradora"] : parseArr(localUser.roles),
          mustChangePassword: false, updatedAt: nowMs(),
        });
      } else if (!existingTwin || existingTwin.data.username !== username) {
        const teacherRec = teacherRecordForUser(localUser.id);
        await withWriteTimeout(cloud.fs.collection("usuarios").doc(newUid).set({
          nombre: localUser.name, username,
          estado: "activa",
          roles: isAdmin ? ["Administradora"] : parseArr(localUser.roles),
          teacherPick: localUser.teacherPick ?? null,
          mustChangePassword: false,
          ...(isAdmin
            ? { grupos: [], asignaturas: [], gruposTitular: [] }
            : profileScopeFields(teacherRec)),
          createdAt: localUser.createdAt ?? nowMs(), updatedAt: nowMs(),
          refundada: true, previousUid: oldUid,
          // Compatibilidad con reglas anteriores a v36 (rama de
          // migración); las v36 la ignoran y exigen copia exacta.
          ...(isAdmin ? {} : { migrada: true }),
        }), 15000);
      } else if (existingTwin.data.mustChangePassword) {
        try { await writeProfile(newUid, { mustChangePassword: false, updatedAt: nowMs() }); } catch { /* noop */ }
      }
      // Verificación del paso: la ficha vigente existe y es de esta
      // cuenta antes de declarar nada.
      const twinNow = await fetchProfile(newUid).catch(() => null);
      if (!twinNow || twinNow.data.username !== username || twinNow.data.estado !== "activa") {
        throw Object.assign(new Error("ficha-no-verificada"), { code: "ficha-no-verificada" });
      }
      saveAttempt("ficha", newUid);
    } catch (e) {
      // A mitad de camino: el puente no cruzó. La prueba NO se quema
      // (rec/prov siguen sin usar; el canje «app» vigente sigue
      // vivo), la cola no crece y el intento queda registrado para
      // reintentar el mismo paso. Solo se retira el canje fresco de
      // la vía legada, para que la contraseña escrita no entre por
      // la puerta de atrás mientras el código sigue sin consumirse.
      if (legacyProofCanjeId && legacyProofCanjeId !== proof?.canjeId) {
        try { await withWriteTimeout(cloud.fs.collection("canjes").doc(legacyProofCanjeId).delete(), 10000); } catch { /* noop */ }
      }
      try { await cloud.auth.signOut(); } catch { /* noop */ }
      const code = errCode(e);
      if (e?.proofRejected) {
        return fail("prueba", code, "La nube rechazó la prueba de este puente: puede que tu canje de contraseña sea anterior al sello de procedencia. Entra una vez en sesión activa con la app actualizada (se sella solo) o pide a la administradora una provisional; si eres la administradora, usa un código del papel. Tu código/provisional NO se consumió.");
      }
      if (code === "permission-denied") {
        return fail("reglas", code, "La nube rechazó el puente de re-fundación por sus reglas de seguridad. Tu equipo sigue como estaba, sin perder nada y sin consumir tu código/provisional; el Diagnóstico guarda la causa y el procedimiento de rescate sigue siendo el mismo (un solo equipo, un código del papel).");
      }
      return fail("puente", code, "El puente de re-fundación se cortó a mitad: " + errText(e) + ". Tu equipo sigue como estaba y tu código/provisional no se consumió; inténtalo de nuevo.");
    }
    // 6) Identidad PROBADA antes de adoptar nada en este equipo:
    //    «activa» solo con la sonda de escritura aceptada.
    const candidate = { ...localUser, uid: newUid };
    const vBridge = await activateCloudSession(candidate, parseArr(localUser.roles)[0]);
    if (!vBridge.ok) {
      try { await cloud.auth.signOut(); } catch { /* noop */ }
      cloud.sessionActiva = false;
      cloud.verifiedUid = null;
      return fail("activacion", vBridge.code, vBridge.message);
    }
    saveAttempt("activacion", newUid);
    // 7) Adopción local y limpieza, ya con la sesión real probada.
    const salt = newSalt();
    const hash = await hashPassword(newPassword, salt);
    updateRow("users", localUser.id, { uid: newUid, passwordHash: hash, salt, mustChangePassword: 0 });
    if (DB.authDiag) { DB.authDiag = null; }
    let fresh = findRow("users", localUser.id) ?? localUser;
    fresh = fuseLocalUserDuplicates(username, fresh.id) ?? fresh;
    persistDbNow();
    // El canje «app» rota a la identidad nueva, sellado, con el
    // correo gemelo real usado.
    let rotatedCanjeId = null;
    try {
      rotatedCanjeId = await createCanje("app", username, fresh, newPassword, emailF);
    } catch { /* la limpieza de la administradora lo repone al sincronizar */ }
    if (DB.founderBridgePending?.username === username) delete DB.founderBridgePending;
    if (DB.bridgeAttempt?.username === username) delete DB.bridgeAttempt;
    if (DB.bridgeDiag?.username === username) delete DB.bridgeDiag;
    scheduleSave();
    // La prueba se consume RECIÉN ahora que el puente cruzó:
    // «prov» se quema; «app» de la clave anterior se retira; «rec»
    // lo quema burnRecoveryAfterBridge con su espejo y contador.
    if (proofValid && proof?.canjeId) {
      try {
        if (proof.kind === "prov") {
          await withWriteTimeout(cloud.fs.collection("canjes").doc(proof.canjeId)
            .update({ usedAt: nowMs() }), 10000);
        } else if (proof.kind === "app" && proof.canjeId !== rotatedCanjeId) {
          await withWriteTimeout(cloud.fs.collection("canjes").doc(proof.canjeId).delete(), 10000);
        }
      } catch { /* la limpieza al sincronizar lo retira */ }
    }
    const fullRoles = parseArr(localUser.roles);
    if (isAdmin && fullRoles.length > 1) {
      try { await writeProfile(newUid, { roles: fullRoles, updatedAt: nowMs() }); } catch { /* la ficha conserva Administradora; el resto se repone desde Roles */ }
    }
    clearFailedLogin(username);
    if (isAdmin) {
      try {
        if (DB.recoverySyncPending === username) await syncRecoverySetToCloud(fresh);
        else {
          const left = await refreshRecoveryMirror(fresh);
          if (left === null) await pushRecoveryToDoc(username, fresh.id, true);
        }
      } catch { /* la entrada lo reintenta */ }
    }
    // «credenciales» apunta a la identidad nueva en UNA escritura
    // (la rama del puente en las reglas v36 la acepta tal cual).
    try {
      await withWriteTimeout(cloud.fs.collection("credenciales").doc(username).set({
        uid: newUid, provHash: null, provSalt: null, mustChange: false,
        credentialMode: "app", updatedAt: nowMs(),
      }, { merge: true }), 15000);
    } catch { /* noop */ }
    // La ficha VIEJA queda huérfana: se retira para que no quede una
    // segunda ficha. También cualquier otra ficha gemela de la
    // fundadora que intentos anteriores hubieran dejado (queda UNA).
    if (oldUid && oldUid !== newUid) {
      try { await withWriteTimeout(cloud.fs.collection("usuarios").doc(oldUid).delete(), 10000); } catch { /* la retira la administradora al pasar */ }
    }
    if (isAdmin) {
      try {
        const qs = await withWriteTimeout(cloud.fs.collection("usuarios")
          .where("username", "==", username).get(), 15000);
        const extras = [];
        for (const d of qs.docs) { if (d.id !== newUid) extras.push(d.id); }
        for (const id of extras) {
          try { await withWriteTimeout(cloud.fs.collection("usuarios").doc(id).delete(), 10000); } catch { /* la próxima entrada */ }
        }
      } catch { /* la próxima entrada */ }
    }
    writeHistory([{
      studentName: fresh.name, action: "Re-fundó su acceso a la nube (cuenta gemela verificada con su contraseña)",
      fromGroup: null, toGroup: null, date: todayISO(), roleName: fullRoles[0] ?? "Administradora",
    }]);
    scheduleSave();
    void afterLoginSync(fresh, fullRoles[0] ?? "Administradora");
    return { ok: true };
  }

  // P21: ¿la nube YA tiene su fundación? Devuelve true (la marca
  // ajustes/fundacion EXISTE), false (se leyó la nube y NO existe: nube
  // vacía CONFIRMADA) o null (no se pudo comprobar: sin una sesión válida
  // para leerla — p. ej. el ingreso anónimo no está habilitado — o falló
  // la red). «Sistema vacío» SOLO se declara con el false confirmado:
  // jamás desde el almacenamiento local de este equipo, que en un equipo
  // nuevo está vacío aunque la nube ya tenga su Administradora fundadora.
  async function cloudFoundationState() {
    // P22: un fallo TRANSITORIO (SDK en frío, red que parpadea al abrir)
    // no debe decidir el camino de registro: se reintenta una vez tras
    // una pausa breve antes de declarar «no se pudo comprobar».
    for (let attempt = 0; attempt < 2; attempt++) {
      let createdAnon = false;
      try {
        // v29: la comprobación es de SOLO LECTURA: puede firmar
        // anónimo si el hueco está vacío (sin reemplazar a nadie) y
        // lo cierra al terminar — dejarlo persistido era el secuestro
        // original del hueco de Auth.
        if (!cloud.auth.currentUser) {
          try { await cloud.auth.signInAnonymously(); createdAnon = !!cloud.auth.currentUser?.isAnonymous; } catch { /* noop */ }
        }
        if (!cloud.auth.currentUser) { if (attempt === 0) { await new Promise((r) => setTimeout(r, 800)); continue; } return null; }
        const f = await cloud.fs.collection("ajustes").doc("fundacion").get();
        const exists = f.exists === true;
        if (createdAnon) { try { await cloud.auth.signOut(); } catch { /* noop */ } }
        return exists;
      } catch {
        if (attempt === 0) { await new Promise((r) => setTimeout(r, 800)); continue; }
        return null;
      }
    }
    return null;
  }

  // P22: una acción sobre una cuenta QUE VIVE EN LA NUBE (tiene uid) no
  // puede aplicarse «solo en local» en silencio: si este equipo no está
  // en modo nube (SDK caído, sin conexión), la acción se detiene con un
  // mensaje claro en vez de fingir que valió para todos los equipos.
  function requireCloudForAccount(target, accion) {
    if (target?.uid && cloudConfigured() && cloud.mode !== "cloud") {
      throw new Error(`Sin conexión con la nube: ${accion} no se aplicó. Conéctate a internet y vuelve a intentarlo, para que valga en todos los equipos.`);
    }
  }

  // ------------------------------------------------------------------ acciones de cuentas (despacho)
  Object.assign(Actions, {
    register: async (args) => {
      await cloud.ready;
      return cloud.mode === "cloud" ? cloudRegister(args) : localRegister(args);
    },
    registrationInfo: async () => {
      ensureSeed();
      if (cloud.mode === "cloud") {
        // P21: «sistema vacío» lo decide la NUBE, nunca este equipo. Solo
        // un false CONFIRMADO de cloudFoundationState() (la nube se leyó
        // y no hay marca de fundación) abre el camino de cuenta fundadora.
        // Si la fundación ya existe — o si NO se pudo comprobar — el
        // registro sigue el camino normal: la cuenta nace «pendiente de
        // aprobación», como todas. (Antes, un fallo de lectura caía a
        // contar las cuentas LOCALES: en un equipo nuevo daba «sin
        // cuentas» y se ofrecía la fundadora aunque la nube ya la tenía.)
        // Los topes se verifican al aprobar (Firestore no deja contar
        // cuentas a quien se registra); la lista de llenos va vacía aquí.
        const foundation = await cloudFoundationState();
        return { hasAccounts: foundation !== false, fullRoles: [] };
      }
      if (typeof window !== "undefined" && window.MGE_CLOUD_EXPECTED && !cloudConfigured()) {
        // La página anuncia nube pero su configuración NO cargó en este
        // equipo (archivo perdido, caché cruzada, red): no se puede
        // comprobar nada — jamás «sistema vacío» desde aquí (A-1).
        return { hasAccounts: true, fullRoles: [] };
      }
      if (cloudConfigured()) {
        // Hay nube configurada pero no cargó (sin internet al abrir la
        // app): no se puede comprobar si el sistema está vacío, así que
        // NO se ofrece el camino de fundadora desde este equipo (P21).
        // El registro sigue el camino normal y la cuenta nace pendiente;
        // al volver la conexión se vincula a la nube como pendiente.
        return { hasAccounts: true, fullRoles: [] };
      }
      // Sin nube configurada el sistema ES este equipo: manda lo local.
      const counts = activeRoleCounts();
      return { hasAccounts: DB.tables.users.length > 0, fullRoles: ROLES.filter((r) => roleFull(counts, r)) };
    },
    login: async (args) => {
      await cloud.ready;
      return cloud.mode === "cloud" ? cloudLogin(args) : localLogin(args);
    },
    // P2: la Administradora genera un juego NUEVO de 6 códigos (anula el
    // anterior completo). Se devuelven en texto plano UNA sola vez.
    generateRecoveryCodes: async (args) => {
      await assertAppVersionForRecovery();
      const info = requireSession(args.token);
      if (info.role !== "Administradora" || !parseArr(info.user.roles).includes("Administradora")) {
        throw new Error("Solo la administradora puede generar sus códigos de recuperación.");
      }
      // mge-v33 (trampa B): en un equipo DIVERGIDO (marcador de
      // fundación en otra identidad) generar códigos es una trampa:
      // quedan SOLO en este equipo, no reemplazan los de la nube y
      // ella cree haberlos regenerado (PC del colegio, 2026-12-10:
      // el teléfono siguió mostrando sus 6). Se bloquea ANTES de
      // tocar el juego local. El caso legítimo sigue vivo: sesión
      // muerta en el equipo principal (marcador suyo) genera y avisa.
      if (await founderElsewhere(info.user)) {
        throw new Error("Este equipo no está sincronizado con tu nube: los códigos que generes aquí quedarían SOLO en este equipo y NO reemplazarían los de tu nube (tu juego del papel sigue intacto). Genera el juego en el equipo que sí sincroniza, o sal y entra aquí con la contraseña de tu nube.");
      }
      const codes = await generateRecoverySetLocal(info.user.id, info.user.username);
      // A-2: el juego se empuja a la nube de DOS formas — el arreglo de
      // huellas en «credenciales» (lo lee solo la administradora) y los
      // CANJES direccionados por huella (lo que hace canjeable el juego
      // en una instalación limpia). Si el empuje falla, la pantalla lo
      // dice sin rodeos: esos códigos solo valen en este equipo.
      let cloudWarning = null;
      if (cloud.mode === "cloud") {
        const okDoc = await pushRecoveryToDoc(info.user.username, info.user.id);
        const okCanjes = await pushRecoveryCanjes(info.user.username, info.user, codes);
        if (!okDoc || !okCanjes) {
          // mge-v34: el juego local queda marcado para confirmarse en
          // la nube en cuanto la sesión sea real (p. ej. tras canjear
          // uno aquí mismo y cruzar el puente).
          DB.recoverySyncPending = info.user.username;
          scheduleSave();
          cloudWarning = "Estos códigos quedaron guardados SOLO en este equipo (la nube no los aceptó en este momento). Guárdalos en papel: canjear uno aquí mismo sigue funcionando y, al reconectar, este juego se confirma en la nube.";
        } else {
          if (DB.recoverySyncPending === info.user.username) delete DB.recoverySyncPending;
          DB.recoveryCloudLeft = codes.length;
          DB.recoveryCloudUsername = info.user.username;
          scheduleSave();
        }
      }
      return { codes, cloudWarning };
    },
    // P2: canje de UN código — entra directo a crear la contraseña nueva
    // obligatoria. Los intentos fallidos cuentan para el mismo freno B4
    // y generan la misma alerta; el código usado queda anulado.
    // mge-v27: ABRIR la ventanilla de recuperación no llama a nada (es
    // solo interfaz) y un canje FALLIDO o abandonado deja CERO efectos
    // sobre la cuenta: ni la contraseña, ni mustChangePassword, ni el
    // estado cambian — la contraseña solo cambia tras un canje EXITOSO
    // y al guardar la nueva. Nadie cae en «provisional» por tocar esta
    // pantalla.
    redeemRecoveryCode: async (args) => {
      await cloud.ready;
      ensureSeed();
      await assertAppVersionForRecovery();
      const username = normUsername(args.username);
      assertNotLocked(username);
      const normalized = normalizeRecoveryCode(args.code);
      let user = fuseLocalUserDuplicates(username)
        ?? DB.tables.users.find((u) => u.username === username) ?? null;
      const isLocalAdmin = !!user && user.status === "activa" && parseArr(user.roles).includes("Administradora");
      // 1) El juego guardado en ESTE equipo (si el espejo local es la
      // cuenta Administradora).
      let localMatch = null;
      if (isLocalAdmin && user) {
        for (const c of DB.tables.recoveryCodes.filter((x) => x.userId === user.id && x.usedAt == null)) {
          if (await verifyPassword(normalized, c.salt, c.hash)) { localMatch = c; break; }
        }
      }
      // 2) El CANJE de la nube (R-1/A-2): el documento direccionado por
      // la huella del propio código. Resuelve la identidad de la
      // administradora desde la nube (su uid debe ser el de la marca de
      // fundación) SIN exigir el espejo local previo — vale en una
      // instalación limpia — y el espejo se crea aquí tras el canje
      // válido. Si la nube no es alcanzable, el error lo dice claro.
      // mge-v35: el canje de nube se comprueba SIEMPRE y MANDA sobre
      // el espejo local (también si el código coincide con el juego
      // de este equipo, y aunque su uid sea anterior a una
      // re-fundación: conocer el código acredita el canje, y la
      // identidad vigente es la del marcador). Pero ya NO se quema
      // aquí: el código solo se consume cuando la reconexión cruza
      // el puente (burnRecoveryAfterBridge). Un intento que no
      // cruza no gasta código ni suma un «Sin subir» fantasma.
      let cloudCanje = null;
      let cloudCanjeUsed = false;
      let cloudUnreachable = false;
      let markerUid = undefined;
      if (cloud.mode === "cloud" && cloud.fs) {
        try {
          // v30: la lectura del canje corre con firma temporal
          // (withSignedSlot): la anónima nace y muere dentro de este
          // intento — la v29 la dejaba creada y ESTACIONADA en el
          // hueco (parte del E3 en vivo).
          await withSignedSlot(async () => {
            if (!cloud.auth.currentUser) { cloudUnreachable = true; return; }
            const f = await withWriteTimeout(cloud.fs.collection("ajustes").doc("fundacion").get(), 15000);
            markerUid = f.exists ? (f.data().uid ?? null) : null;
            const canjeId = await canjeIdFor("rec", username, normalized);
            const snap = await withWriteTimeout(cloud.fs.collection("canjes").doc(canjeId).get(), 15000);
            if (snap.exists) {
              const c = snap.data();
              if (c.username === username && c.kind === "rec") {
                if (c.usedAt) cloudCanjeUsed = true;
                else if (c.uid) cloudCanje = { id: canjeId, uid: c.uid, name: c.name ?? null };
              }
            }
          });
        } catch { cloudUnreachable = true; }
      }
      const validCloud = !!cloudCanje;
      if (cloudCanjeUsed && !validCloud) {
        // La nube dice que ya se usó: un espejo local viejo no lo
        // resucita.
        recordFailedLogin(username, !!user);
        throw new Error("Ese código no es válido (o ya fue usado). Revisa el papel de tus códigos e inténtalo de nuevo.");
      }
      if (!localMatch && !validCloud) {
        if (cloudUnreachable && cloudConfigured()) {
          recordFailedLogin(username, !!user);
          throw new Error("No se pudo comprobar el código en la nube desde este equipo: revisa tu conexión a internet e inténtalo de nuevo.");
        }
        if (user && !isLocalAdmin) {
          recordFailedLogin(username, true);
          throw new Error("La recuperación con código es solo para la cuenta Administradora.");
        }
        recordFailedLogin(username, !!user);
        throw new Error("Ese código no es válido (o ya fue usado). Revisa el papel de tus códigos e inténtalo de nuevo.");
      }
      if (validCloud) {
        // La identidad vigente es la del marcador (el canje puede
        // traer un uid anterior a la re-fundación): la fila local la
        // adopta para que el cambio obligatorio cruce el puente.
        const adoptUid = markerUid ?? cloudCanje.uid;
        if (!user) {
          user = insertRow("users", {
            username, name: cloudCanje.name ?? "Administradora",
            roles: JSON.stringify(["Administradora"]), status: "activa",
            teacherPick: null, mustChangePassword: 1, createdAt: nowMs(),
            uid: adoptUid, passwordHash: "", salt: "",
          });
          dirty.delete(`users:${user.id}`);
          scheduleSave();
        } else if (user.uid !== adoptUid) {
          updateRow("users", user.id, { uid: adoptUid });
          user = findRow("users", user.id) ?? { ...user, uid: adoptUid };
        }
        // El juego local sombra de un equipo divergido queda
        // superado por el juego del papel: jamás se confirma encima.
        if (DB.recoverySyncPending === username) {
          delete DB.recoverySyncPending;
          scheduleSave();
        }
      }
      if (!user) {
        recordFailedLogin(username, false);
        throw new Error("Ese código no es válido (o ya fue usado). Revisa el papel de tus códigos e inténtalo de nuevo.");
      }
      // mge-v33 (trampa C): canje SOLO local en equipo divergido
      // (sin canje de nube válido y marcador en otra identidad): el
      // cambio obligatorio que sigue es solo de este equipo. No se
      // toca la nube (ni «credenciales» ni la ficha) y la pantalla
      // lo avisa con esta bandera.
      // mge-v34: si el marcador ya es la gemela de un puente cortado
      // de ESTE equipo, la fila local adopta ese uid y el cambio
      // cruza el puente (no es un equipo divergido ajeno).
      const bridgePending = DB.founderBridgePending;
      if (!validCloud && markerUid && bridgePending && bridgePending.username === username
        && bridgePending.newUid === markerUid && (user.uid ?? null) === bridgePending.oldUid) {
        updateRow("users", user.id, { uid: markerUid });
        user = findRow("users", user.id) ?? { ...user, uid: markerUid };
      }
      const changeLocalOnly = cloud.mode === "cloud" && !validCloud
        && markerUid !== undefined && markerUid !== null && markerUid !== (user.uid ?? null);
      // Sin nube alcanzable, el canje local sigue siendo la salida
      // sin internet de siempre: el cambio se hace en este equipo y
      // el código se quema local al completarlo.
      const recoveryOfflineLocal = cloud.mode === "cloud" && !validCloud
        && cloudUnreachable && !!localMatch && !changeLocalOnly;
      if (localMatch && !validCloud && !changeLocalOnly && !recoveryOfflineLocal
        && cloud.mode === "cloud") {
        // El juego canjeado nació solo en este equipo: se confirma en
        // la nube tras cruzar el puente (huellas + canjes restantes).
        DB.recoverySyncPending = username;
        scheduleSave();
      }
      clearFailedLogin(user.username);
      // mge-v35: todavía NO se quema el código, NO se anula la clave
      // anterior ni se escribe historial: todo eso ocurre recién
      // cuando el cambio obligatorio cruza el puente. Si no cruza,
      // la sesión queda en cambio obligatorio para reintentar ahí
      // mismo sin gastar otro código.
      updateRow("users", user.id, { mustChangePassword: 1 });
      for (const s of [...DB.tables.sessions]) if (s.userId === user.id) deleteRow("sessions", s.id);
      const fresh = findRow("users", user.id) ?? user;
      const session = makeSession({ ...fresh, mustChangePassword: 1 }, "Administradora",
        { changePasswordLocalOnly: changeLocalOnly, changePasswordRecoveryPending: true });
      const sessRow = DB.tables.sessions.find((s) => s.token === session.token);
      if (sessRow) {
        if (cloud.mode === "cloud") sessRow.cloudless = 1;
        if (cloudCanje) sessRow.recoveryCanjeId = cloudCanje.id;
        if (localMatch) sessRow.recoveryLocalId = localMatch.id;
        sessRow.recoveryCloud = validCloud ? 1 : 0;
        if (markerUid) sessRow.recoveryMarkerUid = markerUid;
        if (recoveryOfflineLocal) sessRow.recoveryOfflineLocal = 1;
        scheduleSave();
      }
      recoveryPlainByToken.set(session.token, normalized);
      // v30 (MANDATO 3): el hueco de Auth queda vacío al terminar.
      await evictParkedAnonymous();
      return session;
    },
    sessionInfo: async (args) => {
      const info = requireSession(args.token);
      // P22: sesión restaurada (la app se reabrió con la sesión de 30
      // días): se REANUDA la nube en esta carga. Sin esto el equipo no
      // escuchaba ni subía nada hasta un login completo.
      if (cloud.mode === "cloud" && !info.sess.cloudless && info.user.uid
        && (!cloud.sessionActiva || cloud.verifiedUid !== cloud.auth?.currentUser?.uid)) {
        // ARREGLO ARRANQUE (mge-v11): lo que aquí se espera de la nube va
        // con TIEMPO LÍMITE (4 s). La regresión de mge-v10: sessionInfo
        // esperaba la reanudación COMPLETA (bajada + subida + la
        // migración C-2) y una sola promesa de red trabada dejaba la app
        // en «Cargando…» para siempre. Ahora, si la red no responde a
        // tiempo, manda la sesión LOCAL — que requireSession ya validó
        // en este equipo, el mismo criterio «sin red» del catch de abajo
        // — y la reanudación sigue en segundo plano (resumeCloudSession
        // conserva su promesa y enciende la sincronización al llegar).
        const cloudCheck = (async () => {
          await resumeCloudSession(info.user, info.role);
          // Si hay usuario de Firebase de ESTA cuenta pero su ficha ya
          // no existe en la nube, la cuenta fue eliminada: la sesión
          // local está muerta y se descarta (antes el espejo local la
          // mantenía «viva» para siempre en este equipo).
          const au = cloud.auth?.currentUser;
          if (au && au.uid === info.user.uid) {
            const prof = await fetchProfile(au.uid);
            if (!prof) {
              deleteRow("sessions", info.sess.id);
              throw new Error("Tu cuenta ya no existe en la nube. Habla con la administradora.");
            }
          }
        })();
        // Si vence el límite, el resultado tardío de la comprobación no
        // debe quedar como rechazo sin manejar (y si al final detecta
        // la cuenta eliminada, la sesión local ya quedó borrada: la
        // próxima acción pedirá entrar de nuevo, como corresponde).
        cloudCheck.catch(() => { /* la sesión local de este arranque ya se devolvió */ });
        try {
          await Promise.race([
            cloudCheck,
            new Promise((resolve) => setTimeout(resolve, 4000)),
          ]);
        } catch (e) {
          if (e instanceof Error && e.message.startsWith("Tu cuenta ya no existe")) throw e;
          /* sin red: la sesión local sigue valiendo en este equipo */
        }
      }
      return {
        user: {
          id: info.user.id, name: info.user.name, username: info.user.username,
          roles: parseArr(info.user.roles), activeRole: info.role,
          mustChangePassword: info.user.mustChangePassword === 1,
          changePasswordLocalOnly: info.sess.changeLocalOnly === 1,
          changePasswordRecoveryPending: info.sess.recoveryPending === 1,
        },
      };
    },
    switchRole: async (args) => {
      const info = requireSession(args.token);
      if (!parseArr(info.user.roles).includes(args.role)) throw new Error("No tienes ese rol asignado.");
      info.sess.activeRole = args.role;
      scheduleSave();
      if (cloud.mode === "cloud" && cloud.sessionActiva) void afterLoginSync(info.user, args.role);
      return ok;
    },
    logout: async (args) => {
      const sess = DB.tables.sessions.find((s) => s.token === args.token);
      if (sess) deleteRow("sessions", sess.id);
      persistDbNow();
      quarantineArmed = true; // v28: la próxima entrada reintenta la cuarentena
      if (cloud.mode === "cloud") {
        cloud.sessionUid = null; cloud.sessionActiva = false;
        cloud.verifiedUid = null; cloud.activationCause = null;
        for (const u of cloud.unsubs) { try { u(); } catch { /* noop */ } }
        cloud.unsubs = [];
        try { await cloud.auth.signOut(); } catch { /* noop */ }
      }
      return ok;
    },
    changePassword: async (args) => {
      const info = requireSession(args.token);
      if (cloud.mode === "cloud") {
        if (info.sess.cloudless) {
          // Sesión con provisional o clave de la app: la clave nueva queda
          // guardada en ESTE equipo (su huella local, como en el modo sin
          // nube) y en la nube SOLO se anula la provisional. Desde el
          // cierre C-3, las reglas de «credenciales» ya no aceptan que
          // una sesión sin la cuenta de Firebase Auth ESCRIBA claves:
          // nadie puede plantar credenciales en la cuenta de otra.
          // v30: las escrituras de esta rama corren con firma temporal
          // (withSignedSlot): la anónima que las habilita nace y muere
          // aquí dentro — ya no depende de una que viniera estacionada
          // desde la entrada (eso era parte del secuestro del hueco).
          const salt = newSalt();
          const hash = await hashPassword(args.newPassword, salt);
          // mge-v35: sesión de recuperación con el código AÚN sin
          // quemar: nada se consume ni se finge éxito hasta que el
          // puente cruza.
          const recoveryPending = info.sess.recoveryPending === 1;
          // mge-v33 (trampa C): equipo divergido (marcador en otra
          // identidad y sesión marcada solo local): el cambio es SOLO
          // de este equipo — ni «credenciales», ni ficha, ni canje
          // «app» de la clave escrita, ni re-fundación que deje
          // divergido el otro equipo. La salida sigue siendo entrar
          // con la clave de la nube o canjear un código del papel.
          if (info.sess.changeLocalOnly === 1 || info.sess.recoveryOfflineLocal === 1) {
            updateRow("users", info.user.id, { passwordHash: hash, salt, mustChangePassword: 0 });
            if (recoveryPending) await burnRecoveryAfterBridge(info, { localOnly: true });
            return ok;
          }
          if (parseArr(info.user.roles).includes("Administradora") && await founderElsewhere(info.user)) {
            if (recoveryPending) {
              throw new Error("La reconexión no cruzó todavía: este equipo sigue divergido de tu nube. Tu código NO se consumió: sigue en esta misma pantalla e inténtalo de nuevo sin gastar otro código.");
            }
            updateRow("users", info.user.id, { passwordHash: hash, salt, mustChangePassword: 0 });
            return ok;
          }
          // mge-v36 (P3): NADA se planta antes de cruzar — ni
          // credenciales, ni ficha, ni canje «app» de la clave nueva,
          // ni se borra la prueba de entrada. El puente verifica la
          // prueba PREEXISTENTE (código del papel, provisional o canje
          // «app» sellado de la clave vigente) y solo al cruzar rota
          // el canje, anula la provisional y quema el código. Si no
          // cruza, la prueba queda intacta para reintentar aquí mismo.
          const proof = recoveryPending && info.sess.recoveryCanjeId
            ? { canjeId: info.sess.recoveryCanjeId, kind: "rec" }
            : (info.sess.canjeId ? { canjeId: info.sess.canjeId, kind: info.sess.canjeKind ?? "prov" } : null);
          if (!recoveryPending) {
            updateRow("users", info.user.id, { passwordHash: hash, salt, mustChangePassword: 0 });
          }
          const freshUser = findRow("users", info.user.id) ?? info.user;
          const r = await refoundAdminCloudSession(freshUser, args.newPassword, proof);
          if (r.ok) {
            const sessRow = DB.tables.sessions.find((x) => x.token === args.token);
            if (sessRow) { sessRow.cloudless = 0; delete sessRow.canjeId; delete sessRow.canjeKind; }
            scheduleSave();
            if (recoveryPending) await burnRecoveryAfterBridge(info);
          } else if (recoveryPending) {
            throw new Error(`La reconexión no cruzó todavía (${r.message ?? "la nube no aceptó el puente"}). Tu código NO se consumió: sigue en esta misma pantalla e inténtalo de nuevo sin gastar otro código.`);
          }
          // Sin cruce y sin recuperación: la clave nueva ya quedó en
          // este equipo, la prueba sigue viva para el reintento y el
          // Diagnóstico dice la causa (nunca un «activa» falso).
          return ok;
        }
        const cu = cloud.auth.currentUser;
        if (!cu) throw new Error("Vuelve a entrar e inténtalo de nuevo.");
        try {
          await cu.updatePassword(args.newPassword);
        } catch {
          throw new Error("Por seguridad, vuelve a entrar con tu contraseña actual y cambia la contraseña enseguida.");
        }
        try { await withWriteTimeout(cloud.fs.collection("credenciales").doc(info.user.username).delete(), 10000); } catch { /* noop */ }
        if (info.user.uid) { try { await writeProfile(info.user.uid, { mustChangePassword: false, updatedAt: nowMs() }); } catch { /* noop */ } }
        // mge-v33: la clave nueva rota el canje «app» también en
        // sesión activa (con el correo Auth vigente), para que otro
        // equipo entre con ella y converja; y la huella local se
        // actualiza para que este equipo entre sin internet con ella.
        try {
          const newId = await createCanje("app", info.user.username, info.user, args.newPassword, cu.email ?? null);
          if (info.sess.canjeId && info.sess.canjeKind === "app" && info.sess.canjeId !== newId) {
            try { await withWriteTimeout(cloud.fs.collection("canjes").doc(info.sess.canjeId).delete(), 10000); } catch { /* noop */ }
          }
        } catch { /* la clave ya quedó puesta en Auth */ }
        await cacheLocalCredential(info.user, args.newPassword);
        updateRow("users", info.user.id, { mustChangePassword: 0 });
        return ok;
      }
      const salt = newSalt();
      const hash = await hashPassword(args.newPassword, salt);
      updateRow("users", info.user.id, { passwordHash: hash, salt, mustChangePassword: 0 });
      if (info.sess.recoveryPending === 1) await burnRecoveryAfterBridge(info, { localOnly: true });
      return ok;
    },
    changeMyPassword: async (args) => {
      const info = requireSession(args.token);
      if (cloud.mode === "cloud") {
        if (info.sess.cloudless) {
          // C-3: la clave actual puede vivir en «credenciales» (canjes
          // anteriores al cierre) o en la huella local de este equipo
          // (canjes desde el cierre): se acepta la que coincida. La clave
          // nueva se guarda en este equipo; en la nube ya no se escribe.
          const snap = await withWriteTimeout(cloud.fs.collection("credenciales").doc(info.user.username).get(), 15000).catch(() => null);
          const c = snap?.exists ? snap.data() : null;
          const cloudOk = c?.hash && c?.salt ? await verifyPassword(args.currentPassword, c.salt, c.hash) : false;
          const localOk = info.user.passwordHash && info.user.salt
            ? await verifyPassword(args.currentPassword, info.user.salt, info.user.passwordHash) : false;
          // R-1: el CANJE «app» de la clave actual también la acredita
          // (la lectura de «credenciales» quedó cerrada: en sesiones sin
          // la cuenta de Firebase esa vía ya no responde).
          let canjeOk = false;
          const oldCanjeId = await canjeIdFor("app", info.user.username, args.currentPassword);
          try {
            const cs = await withWriteTimeout(cloud.fs.collection("canjes").doc(oldCanjeId).get(), 15000);
            canjeOk = cs.exists && cs.data().username === info.user.username;
          } catch { /* sin red: mandan las vías locales */ }
          if (!cloudOk && !localOk && !canjeOk) throw new Error("Tu contraseña actual no es correcta.");
          const salt = newSalt();
          const hash = await hashPassword(args.newPassword, salt);
          updateRow("users", info.user.id, { passwordHash: hash, salt });
          // mge-v33: en equipo divergido el cambio es solo local: no
          // se borra ni se planta canje «app» ni se re-funda desde
          // aquí (eso dejaría divergido el equipo que sí sincroniza).
          if (parseArr(info.user.roles).includes("Administradora") && await founderElsewhere(info.user)) return ok;
          // mge-v36 (P3): el canje «app» de la clave ACTUAL es la
          // prueba preexistente del puente; no se borra ni se planta
          // el de la clave nueva antes de cruzar. Si el puente no
          // cruza, la prueba queda intacta y el reintento la
          // reutiliza sin gastar nada.
          const proof = canjeOk ? { canjeId: oldCanjeId, kind: "app" } : null;
          const freshUser = findRow("users", info.user.id) ?? info.user;
          const r = await refoundAdminCloudSession(freshUser, args.newPassword, proof);
          if (r.ok) {
            const sessRow = DB.tables.sessions.find((x) => x.token === args.token);
            if (sessRow) { sessRow.cloudless = 0; delete sessRow.canjeId; delete sessRow.canjeKind; }
            scheduleSave();
          }
          return ok;
        }
        const cu = cloud.auth.currentUser;
        if (!cu) throw new Error("Vuelve a entrar e inténtalo de nuevo.");
        // mge-v33: la re-autenticación va contra la identidad Auth
        // ACTUAL (la gemela «.f» tras una re-fundación), no contra el
        // correo original: con emailFor, la administradora re-fundada
        // no podía cambiar su clave en sesión activa.
        try {
          await cloud.auth.signInWithEmailAndPassword(cu.email ?? emailFor(info.user.username), args.currentPassword);
        } catch { throw new Error("Tu contraseña actual no es correcta."); }
        try {
          await (cloud.auth.currentUser ?? cu).updatePassword(args.newPassword);
        } catch {
          throw new Error("Por seguridad, vuelve a entrar con tu contraseña actual y cambia la contraseña enseguida.");
        }
        if (info.user.uid) { try { await writeProfile(info.user.uid, { mustChangePassword: false, updatedAt: nowMs() }); } catch { /* noop */ } }
        // mge-v33: rotación del canje «app» (muere el de la clave
        // anterior, nace el de la nueva con el correo Auth vigente)
        // para que los demás equipos converjan con la clave nueva.
        try {
          const oldId = await canjeIdFor("app", info.user.username, args.currentPassword);
          const newId = await createCanje("app", info.user.username, info.user, args.newPassword,
            (cloud.auth.currentUser ?? cu).email ?? null);
          if (oldId !== newId) {
            try { await withWriteTimeout(cloud.fs.collection("canjes").doc(oldId).delete(), 10000); } catch { /* noop */ }
          }
        } catch { /* la clave ya quedó puesta en Auth */ }
        await cacheLocalCredential(info.user, args.newPassword);
        updateRow("users", info.user.id, { mustChangePassword: 0 });
        return ok;
      }
      if (!(await verifyPassword(args.currentPassword, info.user.salt, info.user.passwordHash))) throw new Error("Tu contraseña actual no es correcta.");
      const salt = newSalt();
      const hash = await hashPassword(args.newPassword, salt);
      updateRow("users", info.user.id, { passwordHash: hash, salt, mustChangePassword: 0 });
      return ok;
    },
    approveRegistration: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      const target = findRow("users", args.userId);
      if (!target) throw new Error("Esa solicitud ya no existe.");
      if (target.status !== "pendiente") throw new Error("Esa cuenta ya no está pendiente de aprobación.");
      // P22: aprobar una cuenta de la nube SIN nube dejaría la aprobación
      // solo en este equipo y nadie más la vería: se detiene en voz alta.
      requireCloudForAccount(target, "la aprobación");
      const counts = activeRoleCounts();
      if (roleFull(counts, args.role)) throw new Error(roleFullMessage(args.role));
      const tp = parseTeacherPick(target.teacherPick);
      const before = { roles: target.roles, status: target.status, teacherPick: target.teacherPick };
      updateRow("users", args.userId, { roles: JSON.stringify([args.role]), status: "activa", teacherPick: null });
      linkStaffMemberByName(target.id, target.name);
      let teacherId = null;
      if (args.role === "Maestra") teacherId = attachTeacherRecord(target, tp);
      if (cloud.mode === "cloud" && target.uid) {
        const teacherRec = teacherId ? findRow("teachers", teacherId) : teacherRecordForUser(target.id);
        try {
          // v28 (D1): la aprobación se escribe en DOS pasos. El
          // primero lleva SOLO las claves de aprobación (estado,
          // roles, grupos, teacherPick, updatedAt): es el conjunto
          // que las reglas dejan escribir también a la Directora al
          // aprobar. Antes todo iba en UNA escritura con el alcance
          // completo (asignaturas, gruposTitular) y las reglas la
          // rechazaban ENTERA: la aprobación de una Maestra por la
          // Directora fallaba siempre con «revisa tu conexión»
          // (auditoría 2026-12-05). El alcance va en el segundo paso,
          // mejor-esfuerzo: si las reglas lo niegan, la cuenta YA
          // quedó activa en todas partes y su alcance se completa en
          // cuanto la administradora sincronice o se ajusten las
          // reglas (propuesta v28) — nunca bloquea la aprobación.
          const scope = args.role === "Maestra" ? profileScopeFields(teacherRec) : { grupos: [], asignaturas: [], gruposTitular: [] };
          await writeProfile(target.uid, {
            estado: "activa", roles: [args.role], teacherPick: null,
            grupos: scope.grupos, updatedAt: nowMs(),
          });
          if (args.role === "Maestra") {
            try {
              await writeProfile(target.uid, {
                asignaturas: scope.asignaturas, gruposTitular: scope.gruposTitular, updatedAt: nowMs(),
              });
            } catch (e) {
              // v29: el paso 2 lo niegan las reglas a la DIRECTORA
              // (su actualización al aprobar solo admite estado,
              // roles, grupos y teacherPick — ver la propuesta de
              // reglas v29): queda el código REAL en el diagnóstico,
              // no un aviso genérico.
              noteSyncDiag({ via: "aprobacion-alcance", collection: "usuarios", docId: target.uid, code: errCode(e), message: e?.message ?? "" });
              cloud.lastPullError = "La cuenta quedó aprobada; su alcance de maestra (asignaturas y grupos titulares) no subió: " + errText(e) + ". Se completa cuando la administradora sincronice.";
            }
          }
        } catch (e) {
          // P22: la nube no aceptó la aprobación: se revierte lo local
          // para que este equipo no mienta (antes quedaba aprobada solo
          // aquí, sin rastro en la nube ni en los demás equipos).
          // v29: el error dice la causa REAL con su código — prohibido
          // el «(revisa tu conexión)» que ocultó este fallo en vivo.
          noteSyncDiag({ via: "aprobacion", collection: "usuarios", docId: target.uid, code: errCode(e), message: e?.message ?? "" });
          const row = findRow("users", args.userId);
          if (row) { row.roles = before.roles; row.status = before.status; row.teacherPick = before.teacherPick; scheduleSave(); }
          throw new Error("No se pudo guardar la aprobación en la nube: " + errText(e) + ". La solicitud sigue pendiente: inténtalo de nuevo.");
        }
      }
      // mge-v27: la respuesta dice si la cuenta aprobada como Maestra
      // quedó con ficha viva vinculada — si no, «Roles y personal»
      // avisa en el acto en vez de dejarla muda viendo 0 estudiantes.
      const teacherLinked = args.role === "Maestra" ? userHasLiveTeacher(DB.tables.teachers, target) : null;
      return { ok: true, teacherLinked };
    },
    rejectRegistration: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora", "Directora"]);
      const target = findRow("users", args.userId);
      if (!target) throw new Error("Esa solicitud ya no existe.");
      if (target.status !== "pendiente") throw new Error("Solo se puede rechazar una cuenta pendiente de aprobación.");
      // P22: el rechazo borra la cuenta EN LA NUBE primero; si este
      // equipo no está conectado a la nube, el rechazo no se aplica solo
      // en local (eso fue lo que dejó el cambio invisible en los demás
      // equipos en la prueba de las 2:05 p. m.).
      requireCloudForAccount(target, "el rechazo");
      if (cloud.mode === "cloud" && target.uid) {
        try {
          await cloud.fs.collection("usuarios").doc(target.uid).delete();
        } catch (e) {
          noteSyncDiag({ via: "rechazo", collection: "usuarios", docId: target.uid, code: errCode(e), message: e?.message ?? "" });
          throw new Error("No se pudo rechazar en la nube: " + errText(e) + ". La solicitud sigue pendiente: inténtalo de nuevo.");
        }
        try { await cloud.fs.collection("credenciales").doc(target.username).delete(); } catch { /* noop */ }
      }
      for (const s of [...DB.tables.sessions]) if (s.userId === args.userId) deleteRow("sessions", s.id);
      deleteRow("users", args.userId);
      return ok;
    },
    // mge-v27 (espejo del servidor): crea la ficha de Maestros de una
    // cuenta activa con rol Maestra que quedó SIN ficha vinculada —
    // con los datos de su registro si aún están guardados; si no, con
    // su nombre y sin asignaciones, para completarlas en Maestros. Si
    // ya hay una ficha libre con su nombre, la vincula.
    createTeacherForUser: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const target = findRow("users", args.userId);
      if (!target) throw new Error("Esa cuenta ya no existe.");
      if (target.status !== "activa" || !parseArr(target.roles).includes("Maestra")) {
        throw new Error("Esa cuenta no es una maestra activa: no necesita ficha.");
      }
      requireCloudForAccount(target, "la creación de su ficha");
      if (userHasLiveTeacher(DB.tables.teachers, target)) {
        throw new Error("Esa cuenta ya tiene su ficha de maestra vinculada.");
      }
      const teacherId = attachTeacherRecord(target, parseTeacherPick(target.teacherPick));
      const teacherRec = findRow("teachers", teacherId);
      if (cloud.mode === "cloud" && target.uid) {
        try { await writeProfile(target.uid, { ...profileScopeFields(teacherRec), updatedAt: nowMs() }); } catch { /* la ficha local ya quedó creada */ }
        if (teacherRec) void pushDirty();
      }
      writeHistory([{
        studentName: target.name, action: "Ficha de maestra creada desde su cuenta (no tenía ficha vinculada)",
        fromGroup: null, toGroup: teacherRec ? teacherRec.name : null,
        roleName: `${info.role} · ${info.user.name}`, date: todayISO(),
      }]);
      scheduleSave();
      return { teacherId };
    },
    // mge-v27 (espejo del servidor): enlaza una cuenta de Maestra sin
    // ficha a una ficha EXISTENTE libre, desde el aviso de su tarjeta.
    linkUserTeacher: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const target = findRow("users", args.userId);
      if (!target) throw new Error("Esa cuenta ya no existe.");
      if (target.status !== "activa" || !parseArr(target.roles).includes("Maestra")) {
        throw new Error("Esa cuenta no es una maestra activa: no se puede enlazar a una ficha.");
      }
      const teacher = findRow("teachers", args.teacherId);
      if (!teacher) throw new Error("Esa ficha de maestra ya no existe.");
      if (teacher.userId != null && teacher.userId !== target.id) {
        throw new Error("Esa ficha ya está vinculada a otra cuenta.");
      }
      const mine = teacherRecordForUser(args.userId);
      if (mine && mine.id !== teacher.id) {
        throw new Error("Esa cuenta ya tiene otra ficha vinculada.");
      }
      requireCloudForAccount(target, "el enlace de su ficha");
      updateRow("teachers", teacher.id, { userId: target.id });
      if (cloud.mode === "cloud" && target.uid) {
        try { await writeProfile(target.uid, { ...profileScopeFields(teacher), updatedAt: nowMs() }); } catch { /* el enlace local ya quedó hecho */ }
        void pushDirty();
      }
      writeHistory([{
        studentName: target.name, action: "Cuenta enlazada a su ficha de maestra existente",
        fromGroup: null, toGroup: teacher.name,
        roleName: `${info.role} · ${info.user.name}`, date: todayISO(),
      }]);
      scheduleSave();
      return ok;
    },
    updateUserRoles: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      if (args.userId === info.user.id && !args.roles.includes("Administradora")) {
        throw new Error("No puedes quitarte tu propio rol de Administradora.");
      }
      const target = findRow("users", args.userId);
      if (!target) throw new Error("Esa cuenta ya no existe.");
      requireCloudForAccount(target, "el cambio de roles");
      const roles = [...new Set(args.roles)];
      const beforeRoles = target.roles;
      if (target.status === "activa") {
        const counts = activeRoleCounts();
        const current = parseArr(target.roles);
        for (const r of roles) {
          if (!current.includes(r) && roleFull(counts, r)) throw new Error(roleFullMessage(r));
        }
      }
      updateRow("users", args.userId, { roles: JSON.stringify(roles) });
      const linked = teacherRecordForUser(args.userId);
      let teacherRec = linked;
      if (roles.includes("Maestra") && !linked) {
        const match = DB.tables.teachers.find((t) => t.userId == null && normPersonName(t.name) === normPersonName(target.name));
        if (match) { updateRow("teachers", match.id, { userId: args.userId }); teacherRec = match; }
        else {
          teacherRec = insertRow("teachers", {
            name: target.name.startsWith("Profe") ? target.name : `Profe ${target.name}`,
            kind: "aula", subjects: "[]", grades: "[]", tandas: "[]", sections: JSON.stringify(["A"]),
            groupsList: "[]", room: null, userId: args.userId, isExample: 0,
          });
        }
      } else if (!roles.includes("Maestra") && linked) {
        updateRow("teachers", linked.id, { userId: null });
        teacherRec = null;
      }
      if (cloud.mode === "cloud" && target.uid) {
        try {
          await writeProfile(target.uid, {
            roles,
            ...(roles.includes("Maestra") ? profileScopeFields(teacherRec) : { grupos: [], asignaturas: [], gruposTitular: [] }),
            updatedAt: nowMs(),
          });
        } catch (e) {
          // P22: sin nube no hay cambio de roles «a medias»: se revierte
          // lo local y se avisa, igual que en la aprobación.
          noteSyncDiag({ via: "roles", collection: "usuarios", docId: target.uid, code: errCode(e), message: e?.message ?? "" });
          const row = findRow("users", args.userId);
          if (row) { row.roles = beforeRoles; scheduleSave(); }
          throw new Error("No se pudo guardar el cambio de roles en la nube: " + errText(e) + ". Inténtalo de nuevo.");
        }
      }
      writeHistory([{
        studentName: target.name, action: "Cambio de roles de cuenta",
        fromGroup: parseArr(beforeRoles).join(", ") || null, toGroup: roles.join(", "),
        roleName: `${info.role} · ${info.user.name}`, date: todayISO(),
      }]);
      return ok;
    },
    renameUser: async (args) => {
      // PUNTO 28 (consolidación 29-11-2026): la Administradora corrige el
      // NOMBRE de cualquier cuenta — pendiente de aprobación o activa —
      // desde «Roles y personal». Si la cuenta está vinculada a una ficha
      // de maestra, la ficha se corrige con la MISMA propagación del P25
      // (Horarios, conteos y la propia cuenta dicen el nombre nuevo en
      // todas partes; nada se crea ni se duplica). Si está vinculada a
      // una persona del personal, esa ficha también se corrige. En la
      // nube se escribe primero el perfil, como las demás acciones de
      // cuentas del P22. Queda en el Historial.
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const name = String(args.name ?? "").trim();
      if (name.length < 2) throw new Error("Escribe el nombre completo.");
      const target = findRow("users", args.userId);
      if (!target) throw new Error("Esa cuenta ya no existe.");
      requireCloudForAccount(target, "el cambio de nombre");
      const oldName = target.name;
      if (oldName === name) return ok;
      if (cloud.mode === "cloud" && target.uid) {
        try { await writeProfile(target.uid, { nombre: name, updatedAt: nowMs() }); }
        catch (e) {
          noteSyncDiag({ via: "renombre", collection: "usuarios", docId: target.uid, code: errCode(e), message: e?.message ?? "" });
          throw new Error("No se pudo guardar el nombre en la nube: " + errText(e) + ". Inténtalo de nuevo.");
        }
      }
      updateRow("users", args.userId, { name });
      const t = teacherRecordForUser(args.userId);
      if (t) {
        updateRow("teachers", t.id, { name });
        for (const e of DB.tables.scheduleEntries) {
          if (e.teacherName === oldName) updateRow("scheduleEntries", e.id, { teacherName: name });
        }
        for (const e of [...DB.tables.teacherEnrollments]) {
          if (e.teacherName === oldName) {
            const { tanda, boys, girls } = e;
            deleteRow("teacherEnrollments", e.id);
            insertRow("teacherEnrollments", { teacherName: name, tanda, boys, girls });
          }
        }
        void cloud.syncTeacherProfileGrupos(t.id);
      }
      for (const m of DB.tables.staffMembers) {
        if (m.userId === args.userId && m.name !== name) updateRow("staffMembers", m.id, { name });
      }
      writeHistory([{
        studentName: name,
        action: t ? "Cambio de nombre de maestra" : "Cambio de nombre de cuenta",
        fromGroup: oldName, toGroup: name,
        roleName: `${info.role} · ${info.user.name}`,
        date: todayISO(),
      }]);
      return ok;
    },
    setProvisionalPassword: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      const target = findRow("users", args.userId);
      // P22: si la cuenta vive en la nube, la provisional se pone EN LA
      // NUBE; caer al camino local en silencio la dejaría inservible.
      requireCloudForAccount(target, "la contraseña provisional");
      if (cloud.mode === "cloud") {
        if (!target?.uid) throw new Error("Esa cuenta ya no existe.");
        // mge-v33: si la cuenta cruzó el puente gemelo, el espejo
        // local de la administradora puede traer el uid anterior: se
        // resuelve la ficha VIGENTE en la nube antes de escribir.
        try {
          const profiles = await listProfiles();
          const mine = profiles.filter((x) => x.data.username === target.username)
            .sort((a, b) => (b.data.updatedAt ?? 0) - (a.data.updatedAt ?? 0))[0];
          if (mine && mine.uid !== target.uid) {
            updateRow("users", target.id, { uid: mine.uid });
            target.uid = mine.uid;
          }
        } catch { /* manda el espejo local */ }
        // R-1: la provisional viaja como CANJE (documento direccionado
        // por la huella de la propia provisional): es lo que la persona
        // canjea al entrar, sin que nadie lea «credenciales». Si el
        // canje no se puede crear, la provisional NO se da por puesta.
        try {
          await createCanje("prov", target.username, target, args.newPassword);
        } catch (e) {
          noteSyncDiag({ via: "provisional", collection: "canjes", code: errCode(e), message: e?.message ?? "" });
          throw new Error("No se pudo guardar la contraseña provisional en la nube: " + errText(e) + ". Inténtalo de nuevo.");
        }
        const salt = newSalt();
        const provHash = await hashPassword(args.newPassword, salt);
        await cloud.fs.collection("credenciales").doc(target.username).set({
          uid: target.uid, provHash, provSalt: salt, mustChange: true, updatedAt: nowMs(),
        }, { merge: true });
        await writeProfile(target.uid, { mustChangePassword: true, updatedAt: nowMs() });
        updateRow("users", args.userId, { mustChangePassword: 1 });
      } else {
        const salt = newSalt();
        const hash = await hashPassword(args.newPassword, salt);
        updateRow("users", args.userId, { passwordHash: hash, salt, mustChangePassword: 1 });
      }
      for (const s of [...DB.tables.sessions]) if (s.userId === args.userId) deleteRow("sessions", s.id);
      if (target) clearFailedLogin(target.username);
      return ok;
    },
    deleteUser: async (args) => {
      const info = requireSession(args.token);
      requireRole(info, ["Administradora"]);
      if (args.userId === info.user.id) throw new Error("No puedes eliminar tu propia cuenta.");
      const target = findRow("users", args.userId);
      requireCloudForAccount(target, "la eliminación de la cuenta");
      if (cloud.mode === "cloud" && target?.uid) {
        try {
          await cloud.fs.collection("usuarios").doc(target.uid).delete();
        } catch (e) {
          noteSyncDiag({ via: "eliminar-cuenta", collection: "usuarios", docId: target.uid, code: errCode(e), message: e?.message ?? "" });
          throw new Error("No se pudo eliminar la cuenta en la nube: " + errText(e) + ". Inténtalo de nuevo.");
        }
        try { await cloud.fs.collection("credenciales").doc(target.username).delete(); } catch { /* noop */ }
      }
      for (const s of [...DB.tables.sessions]) if (s.userId === args.userId) deleteRow("sessions", s.id);
      const t = teacherRecordForUser(args.userId);
      if (t) updateRow("teachers", t.id, { userId: null });
      for (const m of DB.tables.staffMembers) if (m.userId === args.userId) updateRow("staffMembers", m.id, { userId: null });
      deleteRow("users", args.userId);
      // PUNTO 28: la eliminación queda en el Historial. La ficha de la
      // maestra NO se borra: queda «esperando vinculación», como siempre.
      if (target) {
        writeHistory([{
          studentName: target.name, action: "Cuenta eliminada",
          fromGroup: null, toGroup: null,
          roleName: `${info.role} · ${info.user.name}`, date: todayISO(),
        }]);
      }
      return ok;
    },
    // P22: «Restablecer desde la nube» — la vía segura para un equipo cuya
    // copia local divergió (datos de ejemplo viejos, conteos distintos):
    // descarta TODOS los datos locales y adopta la nube entera. No toca
    // la nube ni la cuenta/sesión de la persona que lo pulsa.
    resetFromCloud: async (args) => {
      await assertAppVersionForRecovery();
      const info = requireSession(args.token);
      // v29 (MANDATO 3b): el restablecimiento ya NO muere al instante
      // con un genérico. Su primer paso es COMPROBAR la vía de nube
      // con la causa real a la vista, y el vaciado local SOLO ocurre
      // tras una bajada de prueba completa y sin errores en las
      // colecciones centrales: si la nube no responde, este equipo
      // queda intacto y el error dice exactamente qué falló.
      if (!cloudConfigured() || !cloud.fs) {
        throw new Error("Este equipo no tiene la nube configurada: no hay copia en la nube que adoptar.");
      }
      const verifiedNow = () => cloud.sessionActiva
        && cloud.verifiedUid && cloud.verifiedUid === cloud.auth?.currentUser?.uid;
      if (cloud.mode !== "cloud" || !verifiedNow()) {
        // Una sesión de CANJE o de respaldo local es «sin nube» POR
        // DISEÑO: su causa se dice primero, sin pasar por la
        // reanudación. mge-v34: sin anotar [sesion-sin-nube] en cada
        // pulsación ni voltear el estado — la misma causa, siempre.
        if (info.sess.cloudless) {
          const why = cloud.activationCause?.message ?? DB.bridgeDiag?.message
            ?? (DB.authDiag?.diverged
              ? "tu sesión es SOLO LOCAL y la contraseña de la nube de tu cuenta es OTRA"
              : "tu sesión es SOLO LOCAL (entraste con provisional o con la clave de la app, sin la contraseña de la nube): la sincronización está apagada en este equipo");
          throw new Error(`No se pudo restablecer: ${why}. Sigue el procedimiento de reconexión del Diagnóstico (un solo equipo). Tus datos locales NO se tocaron.`);
        }
        const resumed = info.user.uid ? await resumeCloudSession(info.user, info.role) : false;
        if (!resumed || !verifiedNow()) {
          const r = cloud.lastResume;
          const reasonText = cloud.activationCause?.message ?? {
            "sesion-anonima-ocupando-auth": "una sesión ANÓNIMA de Firebase ocupaba el hueco de autenticación y ya se cerró: cierra sesión y vuelve a entrar con tu cuenta para restablecer",
            "sin-usuario-en-firebase-auth": "este equipo no tiene sesión de Firebase Auth (la guardada venció o se cerró): cierra sesión y vuelve a entrar con tu cuenta",
            "firebase-auth-es-de-otra-cuenta": "la sesión de Firebase Auth de este equipo es de OTRA cuenta: cierra sesión y entra con la tuya",
            "la-cuenta-ya-no-existe-en-la-nube": "tu cuenta ya no existe en la nube (fue eliminada): habla con la administradora",
            "la-ficha-sigue-pendiente-de-aprobacion": "tu cuenta sigue pendiente de aprobación en la nube",
            "error-al-leer-la-ficha": "no se pudo leer tu ficha en la nube",
            "sin-sesion-local-de-nube": "tu sesión de este equipo es SOLO LOCAL (entraste con provisional o con la clave de la app, sin la contraseña de la nube): la sincronización está apagada en este equipo hasta que entres con tu contraseña de la nube",
          }[r?.reason ?? ""] ?? "no se pudo reanudar la sesión de nube";
          throw new Error(`No se pudo restablecer: ${reasonText}. Tus datos locales NO se tocaron.`);
        }
      }
      // Bajada de PRUEBA (sin vaciar nada): si las colecciones
      // centrales no bajan limpias, no se descarta nada.
      const teacherRec0 = teacherRecordForUser(info.user.id);
      let probe = await pullAll(info.role, teacherRec0, true);
      // mge-v32/v34: una bajada DIFERIDA (la identidad aún se
      // establece) no es una bajada limpia ni una acusación: se
      // re-verifica una vez y, si sigue diferida, el error es neutro
      // y el estado no se voltea.
      if (probe?.deferred) {
        await resumeCloudSession(info.user, info.role);
        probe = await pullAll(info.role, teacherRec0, true);
      }
      if (probe?.deferred) {
        throw new Error("No se pudo restablecer: la sesión de nube de este equipo aún no está lista (la identidad de Firebase sigue estableciéndose). Tus datos locales NO se tocaron; espera unos segundos e inténtalo de nuevo.");
      }
      const coreBad = (probe?.errors ?? []).filter((e) => ["estudiantes", "usuarios", "maestras", "ajustes"].includes(e.collection));
      if (coreBad.length > 0) {
        const f0 = coreBad[0];
        // Si la nube rechaza la bajada, la identidad ya no tiene
        // derechos: se marca NO activa con su causa (una sola línea),
        // en vez de seguir diciendo activa y fallar en bucle.
        if (f0.code === "permission-denied") await activateCloudSession(info.user, info.role);
        throw new Error(`No se pudo restablecer: la bajada de prueba falló en «${f0.collection}»: ${errText({ code: f0.code, message: f0.message })}. Tus datos locales NO se tocaron; inténtalo de nuevo con conexión.`);
      }
      const KEEP = new Set(["users", "sessions", "recoveryCodes", "failedLogins", "settings"]);
      for (const t of TABLES) {
        if (KEEP.has(t)) continue;
        DB.tables[t] = [];
        DB.seq[t] = 0;
      }
      DB.tombstones = [];
      dirty.clear();
      DB.quarantined = {};
      DB.pushFails = {};
      // S-3: bajada COMPLETA de verdad — las marcas de agua se limpian
      // ANTES de bajar y el equipo solo se marca sincronizado DESPUÉS
      // de completar la bajada entera, nunca antes.
      for (const k of Object.keys(pullWm)) delete pullWm[k];
      savePullWm();
      const syncedRow = DB.tables.settings.find((r) => r.key === "cloud_synced_once");
      if (syncedRow) syncedRow.value = "0";
      scheduleSave();
      const teacherRec = teacherRecordForUser(info.user.id);
      const pulled = await pullAll(info.role, teacherRec, true);
      if ((pulled?.errors ?? []).length > 0) {
        const f0 = pulled.errors[0];
        cloud.lastPullError = `El restablecimiento bajó la nube, pero «${f0.collection}» falló: ${errText({ code: f0.code, message: f0.message })}. Se reintenta solo; el detalle está en el Diagnóstico.`;
      }
      // La bajada terminó: recién ahora el equipo se marca sincronizado
      // (y ese ajuste no se empuja: es estado de ESTE equipo).
      setSetting("cloud_synced_once", "1");
      dirty.delete("settings:general"); // el restablecer no empuja nada
      scheduleSave();
      subscribeCloud(info.role, teacherRec);
      notifyUiRefresh();
      return { students: DB.tables.students.length, teachers: DB.tables.teachers.length };
    },
    // v29: reintento manual desde «Diagnóstico de sincronización»:
    // devuelve la cuarentena a la cola, rearma el freno de volumen y
    // fuerza una pasada de subida + bajada en el acto, devolviendo el
    // estado resultante para mostrarlo sin recargar.
    retrySyncNow: async (args) => {
      const info = requireSession(args.token);
      if (info.role !== "Administradora") throw new Error("Solo la administradora usa el diagnóstico de sincronización.");
      requeueQuarantined();
      pushStalled = false;
      // v30 (MANDATO 3 + E3 en vivo): si una anónima quedó estacionada
      // en el hueco, ESTE botón la desaloja en el acto y el diagnóstico
      // lo refleja con su motivo — en el equipo real de la dueña el
      // reintento de la v29 se limitaba a nombrarla.
      if (cloud.mode === "cloud" && await evictParkedAnonymous()) {
        cloud.lastResume = { ok: false, reason: "sesion-anonima-ocupando-auth", code: null, at: nowMs() };
      }
      if (cloud.mode === "cloud" && info.user.uid
        && (!cloud.sessionActiva || cloud.verifiedUid !== cloud.auth?.currentUser?.uid)) {
        await resumeCloudSession(info.user, info.role);
      }
      if (cloud.mode === "cloud" && cloud.sessionActiva
        && cloud.verifiedUid === cloud.auth?.currentUser?.uid) {
        const teacherRec = teacherRecordForUser(info.user.id);
        await pullAll(info.role, teacherRec);
        await pushDirty();
      }
      scheduleSave();
      return { ok: true, pending: dirty.size, quarantined: DB.quarantined ? Object.keys(DB.quarantined).length : 0 };
    },
    // v30: reintento MANUAL de la re-fundación desde «Diagnóstico de
    // sincronización» — para cuando el puente no cruzó en el cambio de
    // clave obligatorio (p. ej. faltaban las reglas v30 y ya se
    // pegaron). Acredita la contraseña ACTUAL de este equipo (huella
    // local o canje «app») y cruza el puente con la NUEVA, sin gastar
    // otro código de recuperación.
    refoundCloudSession: async (args) => {
      await assertAppVersionForRecovery();
      const info = requireSession(args.token);
      if (info.role !== "Administradora" || !parseArr(info.user.roles).includes("Administradora")) {
        throw new Error("Solo la administradora puede restablecer su acceso a la nube.");
      }
      if (cloud.mode !== "cloud") throw new Error("Este equipo no está en modo nube.");
      if (cloud.sessionActiva && cloud.verifiedUid === cloud.auth?.currentUser?.uid) {
        return { ok: true, pending: dirty.size, message: "Tu sesión de nube ya está activa en este equipo." };
      }
      const user = info.user;
      // mge-v33 (trampa A): si el marcador ya vive en otra identidad,
      // re-fundar desde aquí dejaría divergido el equipo que sí
      // sincroniza. Se detiene ANTES de pedir/aceptar contraseñas y
      // se guía a la salida correcta.
      if (await founderElsewhere(user)) throw new Error(DIVERGED_GUIDANCE);
      let okCurrent = false;
      if (user.passwordHash && user.salt) {
        okCurrent = await verifyPassword(args.currentPassword, user.salt, user.passwordHash);
      }
      // mge-v36 (P2/P3): el canje «app» de la clave actual, si existe
      // en la nube, es la prueba preexistente que el puente presenta;
      // el puente lo retira al cruzar. Sin canje, el puente reutiliza
      // el intento guardado de este equipo si lo hay.
      let proof = null;
      try {
        const appId = await canjeIdFor("app", user.username, args.currentPassword);
        const cs = await withWriteTimeout(cloud.fs.collection("canjes").doc(appId).get(), 15000);
        if (cs.exists && cs.data().username === user.username) { okCurrent = true; proof = { canjeId: appId, kind: "app" }; }
      } catch { /* sin red: manda la huella local */ }
      if (!okCurrent) throw new Error("Tu contraseña actual no es correcta.");
      const r = await refoundAdminCloudSession(user, args.newPassword, proof);
      if (!r.ok) throw new Error(r.message);
      const sessRow = DB.tables.sessions.find((s) => s.token === args.token);
      if (sessRow) { sessRow.cloudless = 0; delete sessRow.canjeId; delete sessRow.canjeKind; }
      scheduleSave();
      return { ok: true, pending: dirty.size, message: "Tu acceso a la nube volvió: la sesión está activa y los cambios pendientes se están subiendo." };
    },
  });

  // ------------------------------------------------------------------ interceptor de acciones
  // La app pide sus datos con POST a «./actions» {action, args}: en la copia
  // desplegable esa dirección no existe en ningún servidor — la responde
  // este motor en el propio equipo. Todo lo demás pasa tal cual.
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : (input?.url ?? "");
    let isActions = false;
    try {
      const u = new URL(url, window.location.href);
      isActions = u.pathname.endsWith("/actions") || u.pathname === "actions";
    } catch { isActions = false; }
    if (!isActions || (init?.method ?? "GET").toUpperCase() !== "POST") {
      return nativeFetch(input, init);
    }
    await dbReady;
    let body = {};
    try { body = JSON.parse(init.body ?? "{}"); } catch { body = {}; }
    // ARRANQUE SIN ESPERA A LA NUBE (mge-v18): cargar el SDK de
    // Firebase son 3 scripts del CDN con 12 s de límite cada uno más la
    // persistencia — con la conexión trabada, esperar a `cloud.ready`
    // antes de CUALQUIER acción sumaba hasta ~39 s a la pantalla de
    // carga. Las acciones de arranque (la sesión guardada y los datos,
    // que viven en este equipo) se responden tras una espera acotada:
    // la nube termina de cargar en segundo plano y entra sola cuando
    // está lista. El resto de acciones sí espera la nube completa.
    if (body.action === "sessionInfo" || body.action === "getData" || body.action === "registrationInfo") {
      await Promise.race([cloud.ready, new Promise((r) => setTimeout(r, 6000))]);
    } else {
      await cloud.ready;
    }
    const action = body.action;
    const args = body.args ?? {};
    const handler = Actions[action];
    try {
      if (!handler) throw new Error(`Acción no disponible en la copia instalada: ${action}`);
      const data = await handler(args);
      scheduleSave();
      return new Response(JSON.stringify({ data }), { status: 200, headers: { "Content-Type": "application/json" } });
    } catch (e) {
      const message = e instanceof Error ? e.message : "Algo salió mal. Inténtalo de nuevo.";
      return new Response(JSON.stringify({ error: message }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
  };
})();
