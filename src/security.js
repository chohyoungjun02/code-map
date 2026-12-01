// Pre-deploy security check: rules over the code plus the import graph, no AI.
// The graph tells which files end up in the browser bundle, which decides how bad a leaked key is.
// shortcut: regex rules find common mistakes only, never prove a project safe; the UI says so.

// Files that run on a server, never in the browser.
const SERVER = /(^|\/)(api|server|pages\/api)\/|(^|\/)route\.[jt]s$|\.(py|java)$/
const TEST = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.py$|Test\.java$/

/** Files bundled for the browser: .jsx/.tsx and 'use client' files plus everything they import, minus server files. */
// shortcut: Next.js server components are .jsx too, and a plain-JS front end (no JSX) is not detected; read index.html script tags if that misleads.
export function browserFiles(files, graph) {
  const seen = new Set()
  const queue = Object.values(graph.nodes).filter((n) => !SERVER.test(n.id) && !TEST.test(n.id) && (n.jsx || /\.[jt]sx$/.test(n.id) || /^\s*['"]use client['"]/.test(files[n.id]))).map((n) => n.id)
  while (queue.length) {
    const id = queue.pop()
    if (seen.has(id) || SERVER.test(id)) continue
    seen.add(id)
    graph.edges.forEach((e) => e.source === id && queue.push(e.target))
  }
  return seen
}

// Keys whose shape gives them away. Checked in order; the first hit on a line wins.
const KEYS = [
  [/sk-ant-[A-Za-z0-9_-]{20,}/, 'Anthropic API 키'],
  [/sk-(?:proj-)?[A-Za-z0-9_-]{20,}/, 'OpenAI API 키'],
  [/AIza[0-9A-Za-z_-]{35}/, 'Google API 키'],
  [/gh[pousr]_[A-Za-z0-9]{36}/, 'GitHub 토큰'],
  [/AKIA[0-9A-Z]{16}/, 'AWS 액세스 키'],
  [/sk_live_[0-9A-Za-z]{20,}/, 'Stripe 비밀 키'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, '개인 키'],
]
const SECRET_VALUE = /(?<![-\w])(api[_-]?key|secret|password|passwd|token)\b['"]?\s*[:=]\s*['"][^'"\s]{8,}['"]/i
const PUBLIC_ENV = /\b(VITE|NEXT_PUBLIC|REACT_APP|EXPO_PUBLIC)_[A-Z0-9_]*(KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*/
const PAID_API = /(api\.openai\.com|generativelanguage\.googleapis\.com|api\.anthropic\.com|api\.stripe\.com)/

// Line rules that apply wherever the file runs. (Patterns are written so this file does not flag itself.)
const LINE_RULES = [
  [/\.run\([^)]*debug\s*=\s*True|^DEBUG\s*=\s*True/, 'mid', '디버그 모드로 실행', '배포한 서버에서 디버그 모드가 켜져 있으면 오류 화면으로 코드가 보이거나 원격으로 코드가 실행될 수 있습니다.', '배포할 때는 debug=False로 두고, 환경 변수로 켜고 끄세요.'],
  [/origins?['"]?\s*[:=]\s*['"]\*['"]|Allow-Origin['"]?\s*[,:]\s*['"]\*|\bcors\(\s*\)|\bCORS\(\s*app\s*\)/, 'mid', 'CORS 전체 허용', '어느 사이트에서든 이 서버 API를 부를 수 있습니다.', '내 프론트엔드 주소만 허용하세요. 예: cors({ origin: "https://내사이트" })'],
  [/dangerously[S]etInnerHTML|\.innerHTML\s*=|\beval\(/, 'mid', 'HTML/코드를 그대로 실행', '사용자가 넣은 글이 들어가면 다른 사람 브라우저에서 스크립트가 실행될 수 있습니다(XSS).', '글자는 textContent나 JSX 중괄호로 넣고, eval은 쓰지 마세요.'],
  [/\b(execute|query|raw)\(\s*(f['"]|['"`][^'"`]*['"`]\s*\+|`[^`]*\$\{)|\b(SELECT|INSERT|UPDATE|DELETE)\s[^;\n]*['"][ ]*\+[ ]*\w|\b(SELECT|INSERT|UPDATE|DELETE)\s[^`\n]*\$\{/, 'mid', 'SQL 문자열 이어 붙이기', '아이디 같은 입력이 SQL에 그대로 들어가면 비밀번호 없이 로그인하거나 DB를 지울 수 있습니다(SQL 인젝션).', '? 나 %s 자리 표시자에 값을 따로 넘기세요.'],
  [/\.(findOne|find|findOneAndUpdate|updateOne|updateMany|deleteOne|deleteMany|countDocuments)\(\s*req\.(body|query|params)\s*[,)]/, 'high', '요청을 그대로 DB 조건으로 사용', '입력 대신 조건 연산자를 보내면 비밀번호 확인을 건너뛰고 로그인할 수 있습니다(NoSQL 인젝션).', '필요한 값만 꺼내 문자열인지 확인한 뒤 조건에 넣으세요. 예: { username: String(req.body.username) }'],
  [/\.(findOne|find)\(\s*\{[^}]*:\s*req\.(body|query)\.\w+/, 'mid', '입력값을 그대로 DB 조건에 넣음', '문자열 대신 객체를 보내면 조건이 바뀔 수 있습니다(NoSQL 인젝션).', '값을 String()으로 바꾸거나 형식을 검사한 뒤 넣으세요.'],
  [/\.(create|insertOne|insertMany|save|update\w*)\(\s*(req\.body|request\.(json|form|get_json\(\)))\s*[,)]|new\s+[A-Z]\w*\(\s*req\.body\s*\)|\.\.\.\s*req\.body\b|Object\.assign\([^,]+,\s*req\.body\s*\)|\*\*\s*request\.(json|form|get_json\(\))/, 'high', '요청 내용을 통째로 저장', '회원가입 요청에 role이나 isAdmin 같은 필드를 몰래 넣으면 그대로 관리자 계정이 됩니다.', '저장할 필드만 골라 넣으세요. 예: { username, email, password: 해시 }'],
]
const PLACEHOLDER = /(^|[\s=(,])\?([\s),'"]|$)|\$\d|%s|=\s*:\w/
// Values the client must not decide, read from a request on the server.
const CLIENT_PRICE = /(req\.body|request\.(json|form))(\.|\[['"])(price|total|cost)\b/
const QUANTITY = /(req\.body|request\.(json|form))(\.|\[['"])(quantity|qty|count|amount)\b/
const CHECKED = /[<>]=?\s*[01]\b|Number\.is(Integer|Finite|NaN)|\bisNaN\(|\bz\.|\bjoi\b|\byup\b|\bvalidator\b|@(Min|Positive)\b|\bconint\b|Field\(/
const STORAGE_ADMIN = /(localStorage|sessionStorage)\.getItem\([^)]*\)[^\n]*admin|(isAdmin|role)\b[^\n]*(local|session)Storage/i
const ADMIN_CHECK = /\b(isAdmin|role)\b[^\n]{0,20}[!=]==?\s*['"]?(true|admin)\b/
const SIGNUP = /signup|sign_up|register|createUser|회원가입/i
const HASHING = /bcrypt|argon2|scrypt|pbkdf2|hashPassword|password_hash|make_password|generate_password_hash|PasswordEncoder|createHash\(/i

/** Does a .gitignore line pattern cover this file? */
// shortcut: handles *, leading / and plain names, not ! negation or **; enough for the usual ".env" / "*.local" lines.
function ignored(gitignore, path) {
  const name = path.split('/').pop()
  return gitignore.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('!')).some((p) => {
    const re = new RegExp('^' + p.replace(/^\//, '').replace(/\/$/, '').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$')
    return re.test(name) || re.test(path)
  })
}

/**
 * files: { path: code }, graph: analyze() result, env: paths of .env files found, gitignore: .gitignore text or null.
 * Returns [{ file, line, level: 'high' | 'mid', title, why, fix }], most severe first.
 */
export function securityCheck(files, graph, { env = [], gitignore = null } = {}) {
  const browser = browserFiles(files, graph)
  const out = []
  const add = (file, line, level, title, why, fix) => out.push({ file, line, level, title, why, fix })

  for (const [file, code] of Object.entries(files)) {
    if (TEST.test(file)) continue // test fixtures are full of fake keys
    const inBrowser = browser.has(file)
    code.split('\n').forEach((text, i) => {
      const line = i + 1
      const key = KEYS.find(([re]) => re.test(text))
      if (key) add(file, line, inBrowser ? 'high' : 'mid', `${key[1]}가 코드에 그대로 적힘`,
        inBrowser ? '이 파일은 브라우저로 가므로, 배포하면 누구나 개발자 도구로 키를 볼 수 있습니다.' : 'Git에 올리면 저장소를 볼 수 있는 사람 모두가 키를 봅니다.',
        '키를 서버의 환경 변수로 옮기고, 이미 올렸다면 키를 새로 발급받으세요.')
      else if (SECRET_VALUE.test(text)) add(file, line, 'mid', '비밀번호나 키로 보이는 값이 코드에 적힘',
        '진짜 값이라면 코드를 본 사람 모두가 알게 됩니다.', '환경 변수로 옮기세요. 예시 값이라면 무시해도 됩니다.')
      const pub = text.match(PUBLIC_ENV)
      if (pub) add(file, line, 'high', `${pub[0]}: 브라우저에 공개되는 환경 변수`,
        `${pub[1]}_ 로 시작하는 환경 변수는 빌드할 때 브라우저 코드에 그대로 들어갑니다.`,
        '비밀 키는 서버(API 라우트, 서버리스 함수)에서만 쓰세요. Firebase나 Supabase anon 키처럼 원래 공개용인 키라면 괜찮습니다.')
      const api = inBrowser && text.match(PAID_API)
      if (api) add(file, line, 'high', `브라우저에서 ${api[1]}를 직접 호출`,
        '브라우저에서 유료 API를 부르려면 키도 브라우저에 있어야 해서, 키가 노출됩니다.',
        '서버 함수(예: /api/...)를 하나 두고, 브라우저는 그 서버를 부르게 하세요.')
      for (const [re, level, title, why, fix] of LINE_RULES) {
        // SQL that already uses placeholders is only gluing column lists together.
        if (re.test(text) && !(title.startsWith('SQL') && PLACEHOLDER.test(text))) add(file, line, level, title, why, fix)
      }
      if (!inBrowser && CLIENT_PRICE.test(text)) add(file, line, 'high', '가격을 클라이언트가 보낸 값으로 씀',
        '요청을 조작해 가격을 1원으로 보내면 그 값으로 결제·주문됩니다.', '가격은 서버가 상품 번호로 DB에서 다시 찾아 계산하세요.')
      if (inBrowser && STORAGE_ADMIN.test(text)) add(file, line, 'high', '관리자 여부를 브라우저 저장소에서 읽음',
        'localStorage 값은 사용자가 개발자 도구로 바로 바꿀 수 있어서, 누구나 관리자가 될 수 있습니다.', '관리자 확인은 서버에서 로그인 세션이나 토큰으로 하세요.')
    })
    // File-wide: a quantity read from the request with no range or type check anywhere in the same file.
    const qty = inBrowser ? -1 : code.split('\n').findIndex((t) => QUANTITY.test(t))
    if (qty >= 0 && !CHECKED.test(code)) add(file, qty + 1, 'mid', '수량 입력값 검사가 없음',
      '수량에 -5나 글자를 보내면 총액이 마이너스가 되거나 잘못된 값이 저장될 수 있습니다.', '서버에서 정수인지, 1 이상인지, 최대값 이하인지 확인하세요.')
  }

  // Project-wide checks: they need to know what the other files do.
  const own = Object.entries(files).filter(([f]) => !TEST.test(f))
  const adminInBrowser = own.find(([f, c]) => browser.has(f) && ADMIN_CHECK.test(c))
  if (adminInBrowser && !own.some(([f, c]) => !browser.has(f) && /admin/i.test(c)))
    add(adminInBrowser[0], adminInBrowser[1].split('\n').findIndex((t) => ADMIN_CHECK.test(t)) + 1, 'high', '관리자 확인이 브라우저에만 있음',
      '서버 코드에는 관리자 확인이 없어서, 화면을 우회해 API를 직접 부르면 관리자 기능이 그대로 실행됩니다.', '관리자 기능 API마다 서버에서 로그인한 사용자의 권한을 확인하세요.')
  const signup = own.find(([f, c]) => !browser.has(f) && SIGNUP.test(c) && /password/i.test(c))
  if (signup && !own.some(([, c]) => HASHING.test(c)))
    add(signup[0], signup[1].split('\n').findIndex((t) => /password/i.test(t)) + 1, 'mid', '비밀번호를 해시하지 않는 것 같음',
      '비밀번호를 그대로 저장하면 DB가 털렸을 때 모든 사용자의 비밀번호가 그대로 보입니다.', 'bcrypt나 argon2로 해시해서 저장하세요.')

  for (const f of env.filter((p) => !/\.(example|sample|template)$/.test(p))) {
    if (gitignore == null) add(f, null, 'high', '.gitignore가 없음', `${f} 파일이 Git에 그대로 올라갈 수 있습니다.`, '.gitignore 파일을 만들고 .env 를 적으세요.')
    else if (!ignored(gitignore, f)) add(f, null, 'high', '.env 파일이 .gitignore에 없음', `${f} 안의 키가 Git에 올라갈 수 있습니다.`, '.gitignore에 .env* 를 추가하세요. 이미 올렸다면 키를 새로 발급받으세요.')
  }
  // One entry per file and problem; later lines only bump `more`, so 13 innerHTML lines read as one item.
  const merged = []
  for (const f of out) {
    const same = merged.find((m) => m.file === f.file && m.title === f.title)
    if (same) same.more = (same.more ?? 0) + 1
    else merged.push(f)
  }
  return merged.sort((a, b) => (a.level === b.level ? 0 : a.level === 'high' ? -1 : 1))
}
