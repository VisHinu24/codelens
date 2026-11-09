/**
 * M5 test plan: what to send to every extracted route, built from the manifest and the handler
 * code (no sandbox needed, so it's unit-tested directly).
 *
 * Per route:
 *   - inputs: body fields the handler reads (`const { a } = req.body`, `req.body.a`), validator
 *     calls in the route line (`body('email')`), else the fields of the model it writes;
 *     query fields; path params (ids resolved to real documents at run time);
 *   - auth: protected when an auth-like middleware guards it; admin when a role check does;
 *   - cases: one valid request plus up to 3 negatives (no token, missing field, wrong type,
 *     malformed id; login: wrong password; register: duplicate account);
 *   - order: register → login → reads and creates → updates → deletes → logout.
 */
import type { ProjectManifest, Route } from '@codelens/shared';
import type { ReadFile } from './start';

type Model = ProjectManifest['models'][number];

export type CaseKind =
  'valid' | 'no_auth' | 'missing_field' | 'wrong_type' | 'bad_id' | 'wrong_password' | 'duplicate';

export type ApiCase = {
  kind: CaseKind;
  /** Body field the negative case changes. */
  field?: string;
  /** wrong_type: what is sent instead (`object` = `{ "$ne": null }`, else a bad string). */
  value?: 'object' | 'number' | 'boolean' | 'date' | 'id';
};

export type BodyField = {
  name: string;
  type?: string;
  required: boolean;
  unique?: boolean;
  ref?: string;
  enum?: string[];
  from: 'handler' | 'validator' | 'model';
};

export type ParamSpec = { name: string; kind: 'id' | 'other'; model?: string };

export type RoutePlan = {
  id: string;
  method: Route['method'];
  /** As declared, e.g. `/api/posts/:id`. */
  path: string;
  /** Path the runner fills in (params kept as `:name`), or null when it can't be called. */
  url: string | null;
  protected: boolean;
  admin: boolean;
  role: 'register' | 'login' | 'logout' | null;
  model: string | null;
  handlerName: string | null;
  body: BodyField[];
  /** The handler passes `req.body` on whole (to a model or service). */
  wholesale: boolean;
  query: string[];
  params: ParamSpec[];
  cases: ApiCase[];
  /** Why it won't be called (unmounted router, regex path). */
  skip?: string;
};

export type ApiPlan = {
  routes: RoutePlan[];
  auth: { register: string | null; login: string | null };
  userModel: string | null;
  /** Set on the test user after it registers, so admin-only routes can run. */
  promote: Record<string, unknown>;
};

const AUTH_MW =
  /auth|protect|verif|jwt|token|guard|admin|login|require(d)?user|ensure|isLogged|isUser|permission|role|restrict|private|secure|passport\.authenticate/i;
const NOT_AUTH_MW =
  /^(express\.|cors|helmet|morgan|cookieParser|bodyParser|session$|passport\.(initialize|session)$|multer|upload|compression|rateLimit|limiter|validate)/i;
const ADMIN_MW = /admin|role|permission|restrict|authori[sz]e|superuser|isOwner|owner/i;
const REGISTER = /regist|sign-?_?up|create-?_?account|createuser|newuser|adduser/i;
const LOGIN = /log-?_?in|sign-?_?in|authenticate|authuser|\/auth\/?$|\/session|\/token$/i;
const LOGOUT = /log-?_?out|sign-?_?out/i;
const AUTO_FIELDS = new Set(['_id', '__v', 'createdAt', 'updatedAt', 'id']);
const ID_PARAM = /(^id$|id$|_id$|^_id)/i;

export const isAuthMiddleware = (m: string) => AUTH_MW.test(m) && !NOT_AUTH_MW.test(m);

/** Lines of the handler function starting at `line`, up to its closing brace (max 200 lines). */
export function handlerSource(text: string, line: number | undefined): string {
  if (!line) return '';
  const lines = text.split('\n').slice(line - 1, line - 1 + 200);
  let depth = 0;
  let opened = false;
  const out: string[] = [];
  for (const l of lines) {
    out.push(l);
    const code = l.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '""').replace(/\/\/.*$/, '');
    for (const ch of code) {
      if (ch === '{') {
        depth++;
        opened = true;
      } else if (ch === '}') depth--;
    }
    if (opened && depth <= 0) break;
    if (!opened && out.length > 3 && /\)\s*;?\s*$/.test(l)) break; // one-liner `(req, res) => res.json(x)`
  }
  return out.join('\n');
}

/** The handler named last in a route declaration: `router.post('/x', auth, ctrl.postSignup)` → `postSignup`. */
export function lastCallee(declared: string): string | null {
  const call =
    declared.match(/\.(?:get|post|put|patch|delete|all|route)\s*\(([\s\S]*?)\)\s*;?\s*$/m)?.[1] ??
    declared;
  const names = [...call.matchAll(/(?:^|[\s,(.])([A-Za-z_$][\w$]*)\s*(?=[,)]|$)/g)].map(
    (m) => m[1]!,
  );
  return names.at(-1) ?? null;
}

/**
 * Line of a named handler when static analysis only found its file (class methods, object
 * literals): `postSignup(req, res) {`, `postSignup: async (`, `postSignup = (`, `function postSignup(`.
 */
export function findMethod(text: string, name: string | null): number | undefined {
  if (!name) return undefined;
  const n = name.replace(/\$/g, '\\$');
  const re = new RegExp(
    String.raw`^\s*(?:(?:export\s+)?(?:async\s+)?function\s*\*?\s*${n}\s*\(|(?:static\s+)?(?:async\s+)?${n}\s*\([^)]*\)\s*\{|(?:exports\.|module\.exports\.|this\.)?${n}\s*[:=]\s*(?:async\b|function\b|\(|[\w$]+\s*=>))`,
  );
  const i = text.split('\n').findIndex((l) => re.test(l));
  return i >= 0 ? i + 1 : undefined;
}

function handlerNameOf(src: string): string | null {
  const first = src.split('\n')[0] ?? '';
  const m =
    first.match(/(?:const|let|var|function\*?)\s+([A-Za-z_$][\w$]*)/) ??
    first.match(/exports\.([A-Za-z_$][\w$]*)/) ??
    first.match(/^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*[(:=]/);
  return m?.[1] ?? null;
}

/** Fields read from `req.<what>`: destructuring and member access. */
export function readsFrom(src: string, what: 'body' | 'query'): string[] {
  const out = new Set<string>();
  const destructure = new RegExp(String.raw`\{([^{}]*)\}\s*=\s*req\.${what}\b`, 'g');
  for (const m of src.matchAll(destructure)) {
    for (const part of m[1]!.split(',')) {
      const key = part.split(/[:=]/)[0]!.trim();
      if (key && !key.startsWith('...') && /^[\w$]+$/.test(key)) out.add(key);
    }
  }
  for (const m of src.matchAll(new RegExp(String.raw`req\.${what}\.([A-Za-z_$][\w$]*)`, 'g')))
    out.add(m[1]!);
  for (const m of src.matchAll(
    new RegExp(String.raw`req\.${what}\[\s*['"]([\w$.-]+)['"]\s*\]`, 'g'),
  ))
    out.add(m[1]!);
  return [...out];
}

const singular = (s: string) =>
  s.endsWith('ies')
    ? s.slice(0, -3) + 'y'
    : s.endsWith('ses')
      ? s.slice(0, -2)
      : s.replace(/s$/, '');

function modelByName(models: Model[], name: string | undefined | null): Model | undefined {
  if (!name) return undefined;
  const n = singular(name.toLowerCase().replace(/[_-]/g, ''));
  return models.find(
    (m) => m.name.toLowerCase() === n || m.name.toLowerCase() === name.toLowerCase(),
  );
}

/** The model the handler works on: one it creates or updates, else one it mentions, else the path. */
function modelOf(src: string, route: Route, models: Model[]): Model | undefined {
  const write =
    /\.(create|insertMany|findByIdAndUpdate|findOneAndUpdate|updateOne|updateMany|findByIdAndDelete|findOneAndDelete|deleteOne|deleteMany)\s*\(/;
  let mentioned: Model | undefined;
  for (const m of models) {
    const re = new RegExp(String.raw`\b(new\s+${m.name}\s*\(|${m.name}\s*\.\s*\w+\s*\()`);
    const hit = src.match(re);
    if (!hit) continue;
    if (/^new\s/.test(hit[0]) || write.test(src.slice(hit.index ?? 0, (hit.index ?? 0) + 120)))
      return m;
    mentioned ??= m;
  }
  if (mentioned) return mentioned;
  const segments = route.path
    .split('/')
    .filter((s) => s && !s.startsWith(':') && s !== 'api' && !/^v\d+$/.test(s));
  for (const s of segments.reverse()) {
    const m = modelByName(models, s);
    if (m) return m;
  }
  return undefined;
}

/** Fields the handler insists on: `if (!name || !email)`, `if (!req.body.name)`. */
function requiredInHandler(src: string, fields: string[]) {
  return new Set(
    fields.filter((f) =>
      new RegExp(String.raw`!\s*(req\.body\.)?${f.replace(/\$/g, '\\$')}\b(?!\s*\.)`).test(src),
    ),
  );
}

/** Express path → a path the runner can call, or null for regex routes. */
export function callablePath(path: string): string | null {
  if (/[()[\]\\]|\/:[\w]+\(/.test(path)) return null;
  return path.replace(/\?/g, '').replace(/\*/g, 'codelens-test').replace(/\/+/g, '/');
}

function fieldSpec(
  f: Model['fields'][number],
  from: BodyField['from'],
  required?: boolean,
): BodyField {
  return {
    name: f.name,
    type: f.type,
    required: required ?? f.required,
    ...(f.unique ? { unique: true } : {}),
    ...(f.ref ? { ref: f.ref } : {}),
    ...(f.enum?.length ? { enum: f.enum } : {}),
    from,
  };
}

function wrongTypeFor(f: BodyField): ApiCase['value'] {
  if (f.type === 'Number') return 'number';
  if (f.type === 'Boolean') return 'boolean';
  if (f.type === 'Date') return 'date';
  if (f.type === 'ObjectId' || f.ref) return 'id';
  return 'object';
}

function casesFor(r: Omit<RoutePlan, 'cases'>): ApiCase[] {
  const cases: ApiCase[] = [{ kind: 'valid' }];
  const neg: ApiCase[] = [];
  const required = r.body.filter((f) => f.required);
  const target = required[0] ?? r.body[0];
  if (r.role === 'login') {
    neg.push({ kind: 'wrong_password' });
    const pw = r.body.find((f) => /password|passwd|pwd/i.test(f.name));
    if (target) neg.push({ kind: 'missing_field', field: (pw ?? target).name });
    const user = r.body.find((f) => !/password|passwd|pwd/i.test(f.name));
    // An object instead of the email/username: the classic NoSQL login bypass.
    if (user) neg.push({ kind: 'wrong_type', field: user.name, value: 'object' });
    return [...cases, ...neg.slice(0, 3)];
  }
  if (r.role === 'register') {
    neg.push({ kind: 'duplicate' });
    if (target) neg.push({ kind: 'missing_field', field: target.name });
    const typed = r.body.find((f) => /e-?mail/i.test(f.name)) ?? target;
    if (typed) neg.push({ kind: 'wrong_type', field: typed.name, value: wrongTypeFor(typed) });
    return [...cases, ...neg.slice(0, 3)];
  }
  if (r.protected) neg.push({ kind: 'no_auth' });
  const writes = ['POST', 'PUT', 'PATCH'].includes(r.method);
  if (writes && target) {
    if (required.length) neg.push({ kind: 'missing_field', field: required[0]!.name });
    const typed = r.body.find((f) => f.type && f.type !== 'String') ?? target;
    neg.push({ kind: 'wrong_type', field: typed.name, value: wrongTypeFor(typed) });
  }
  if (r.params.some((p) => p.kind === 'id')) neg.push({ kind: 'bad_id' });
  return [...cases, ...neg.slice(0, 3)];
}

const METHOD_ORDER: Record<string, number> = {
  GET: 0,
  HEAD: 0,
  OPTIONS: 0,
  ALL: 0,
  POST: 1,
  PUT: 2,
  PATCH: 2,
  DELETE: 3,
};
function rank(r: RoutePlan) {
  if (r.role === 'register') return 0;
  if (r.role === 'login') return 1;
  if (r.role === 'logout') return 9;
  if (r.method === 'DELETE') return 8;
  const hasParam = r.params.length > 0;
  return 2 + (METHOD_ORDER[r.method] ?? 0) * 1.5 + (hasParam && r.method === 'GET' ? 1.5 : 0);
}

export async function apiPlan(manifest: ProjectManifest, read: ReadFile): Promise<ApiPlan> {
  const files = new Map<string, string>();
  const text = async (f: string) => {
    if (!files.has(f)) files.set(f, (await read(f)) ?? '');
    return files.get(f)!;
  };
  const models = manifest.models;
  const plans: RoutePlan[] = [];

  for (const route of manifest.routes) {
    const declared = handlerSource(await text(route.declaredAt.file), route.declaredAt.line)
      .split('\n')
      .slice(0, 12)
      .join('\n');
    const handlerText = await text(route.handler.file);
    const line = route.handler.line ?? findMethod(handlerText, lastCallee(declared));
    const src = handlerSource(handlerText, line);
    const inline =
      route.handler.line === route.declaredAt.line && route.handler.file === route.declaredAt.file;
    const handlerName = inline ? null : (handlerNameOf(src) ?? lastCallee(declared));
    const model = modelOf(src, route, models);
    const authMw = route.middleware.filter(isAuthMiddleware);
    const isProtected = authMw.length > 0;
    const admin = authMw.some((m) => ADMIN_MW.test(m));
    // Path and handler name are tested apart: `\/auth$` must match the path's end.
    const label = { test: (re: RegExp) => re.test(route.path) || re.test(handlerName ?? '') };
    const role: RoutePlan['role'] =
      route.method === 'POST' && label.test(LOGOUT)
        ? 'logout'
        : label.test(LOGOUT) && route.method === 'GET'
          ? 'logout'
          : route.method === 'POST' && label.test(REGISTER) && !LOGIN.test(handlerName ?? '')
            ? 'register'
            : route.method === 'POST' && label.test(LOGIN)
              ? 'login'
              : null;

    // Body inputs.
    const fromHandler = readsFrom(src, 'body');
    const fromValidators = [...declared.matchAll(/\b(?:body|check)\(\s*['"`]([\w.]+)['"`]/g)].map(
      (m) => m[1]!,
    );
    const wholesale =
      /\(\s*req\.body\s*[,)]|\.\.\.\s*req\.body|=\s*req\.body\s*;?\s*$/m.test(src) &&
      !fromHandler.length;
    const required = requiredInHandler(src, fromHandler);
    const names = [...new Set([...fromHandler, ...fromValidators])].filter(
      (n) => !AUTO_FIELDS.has(n),
    );
    // Updates (PUT / PATCH) are partial: only fields the handler itself insists on are required.
    const creates = route.method === 'POST';
    let body: BodyField[] = names.map((n) => {
      const f = model?.fields.find((x) => x.name === n);
      const from = fromValidators.includes(n) && !fromHandler.includes(n) ? 'validator' : 'handler';
      return f
        ? fieldSpec(f, from, (creates && f.required) || required.has(n))
        : { name: n, required: required.has(n), from };
    });
    const writes = ['POST', 'PUT', 'PATCH'].includes(route.method);
    if (writes && (!body.length || wholesale) && model) {
      body = model.fields
        .filter((f) => !AUTO_FIELDS.has(f.name) && !f.name.includes('.'))
        // A ref to the owner is usually set from the token, not the body.
        .filter((f) => !(f.ref && route.method !== 'POST'))
        .map((f) => fieldSpec(f, 'model', route.method === 'POST' ? f.required : false));
    }
    if (role === 'login' && !body.length)
      body = [
        { name: 'email', required: true, from: 'model' },
        { name: 'password', required: true, from: 'model' },
      ];

    const params: ParamSpec[] = [...route.path.matchAll(/:([A-Za-z_$][\w$]*)/g)].map((m) => {
      const name = m[1]!;
      if (!ID_PARAM.test(name))
        return { name, kind: 'other', ...(model ? { model: model.name } : {}) };
      const owner = modelByName(models, name.replace(/_?id$/i, '')) ?? model;
      return { name, kind: 'id', ...(owner ? { model: owner.name } : {}) };
    });

    const url = callablePath(route.path);
    const base = {
      id: route.id,
      method: route.method,
      path: route.path,
      url,
      protected: isProtected,
      admin,
      role,
      model: model?.name ?? null,
      handlerName,
      body,
      wholesale,
      query: readsFrom(src, 'query'),
      params,
      ...(!route.mounted
        ? { skip: 'The router is never mounted on the app, so the route cannot be reached.' }
        : !url
          ? { skip: `Pattern route (${route.path}): no concrete URL to call.` }
          : {}),
    };
    plans.push({ ...base, cases: casesFor(base) });
  }

  // No route named like a sign-up: the POST that takes a password and an email / username
  // (and isn't login or a password reset) is the register route, e.g. `POST /api/users`.
  if (!plans.some((p) => p.role === 'register')) {
    const reg = plans
      .filter(
        (p) =>
          p.method === 'POST' &&
          !p.role &&
          !p.protected &&
          !p.skip &&
          !/reset|forgot|change|update|verify|otp/i.test(`${p.path} ${p.handlerName ?? ''}`) &&
          p.body.some((f) => /password|passwd|pwd/i.test(f.name)) &&
          p.body.some((f) => /e-?mail|username|user_?name|phone|mobile/i.test(f.name)),
      )
      .sort((a, b) => a.path.length - b.path.length)[0];
    if (reg) {
      reg.role = 'register';
      reg.cases = casesFor(reg);
    }
  }

  plans.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
  const pick = (role: 'register' | 'login') =>
    plans
      .filter((p) => p.role === role && !p.skip && !/admin/i.test(p.path))
      .sort((a, b) => a.path.length - b.path.length)[0]?.id ??
    plans.find((p) => p.role === role && !p.skip)?.id ??
    null;

  const register = pick('register');
  const regPlan = plans.find((p) => p.id === register);
  const userModel =
    regPlan?.model ??
    models.find((m) => m.fields.some((f) => /password/i.test(f.name)))?.name ??
    modelByName(models, 'user')?.name ??
    null;
  const promote: Record<string, unknown> = {};
  const um = models.find((m) => m.name === userModel);
  for (const f of um?.fields ?? []) {
    if (/^is_?admin$/i.test(f.name) && f.type === 'Boolean') promote[f.name] = true;
    if (/^role$/i.test(f.name)) {
      const admin =
        f.enum?.find((v) => /^admin$/i.test(v)) ?? f.enum?.find((v) => /admin/i.test(v));
      if (admin || !f.enum?.length) promote[f.name] = admin ?? 'admin';
    }
    if (/^roles$/i.test(f.name) && /^Array/.test(f.type)) promote[f.name] = ['user', 'admin'];
  }
  return { routes: plans, auth: { register, login: pick('login') }, userModel, promote };
}
