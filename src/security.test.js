// Run: node src/security.test.js
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { analyze } from './analyze.js'
import { securityCheck, browserFiles } from './security.js'

const fake = 'AIza' + 'x'.repeat(35)
const files = {
  'src/main.jsx': "import App from './App.jsx'\nconst k = '" + fake + "'",
  'src/App.jsx': "import { ask } from './api.js'\nexport default () => <div dangerouslySetInnerHTML={{ __html: x }} />",
  'src/api.js': "const key = import.meta.env.VITE_OPENAI_API_KEY\nfetch('https://api.openai.com/v1/chat', { headers: { key } })",
  'api/chat.js': "const k = '" + fake + "'\nfetch('https://api.openai.com/v1/chat')\napp.use(cors())",
  'app.py': "app.run(debug=True)\ncur.execute(f\"SELECT * FROM t WHERE id={id}\")",
  'src/App.test.jsx': "const k = '" + fake + "'",
}
const graph = analyze(files)
assert.deepEqual([...browserFiles(files, graph)].sort(), ['src/App.jsx', 'src/api.js', 'src/main.jsx'])

const found = securityCheck(files, graph, { env: ['.env', '.env.example'], gitignore: 'node_modules\n*.local' })
const has = (file, title, level) => assert.ok(found.some((f) => f.file === file && f.title.includes(title) && f.level === level), `${file}: ${title} (${level})`)
has('src/main.jsx', 'Google API 키', 'high') // key in a browser file
has('api/chat.js', 'Google API 키', 'mid') // same key on the server: only a Git leak
has('src/api.js', 'VITE_OPENAI_API_KEY', 'high')
has('src/api.js', 'api.openai.com', 'high')
assert.ok(!found.some((f) => f.file === 'api/chat.js' && f.title.includes('api.openai.com')), 'server may call paid APIs')
has('api/chat.js', 'CORS', 'mid')
has('src/App.jsx', 'HTML', 'mid')
has('app.py', '디버그', 'mid')
has('app.py', 'SQL', 'mid')
has('.env', '.gitignore에 없음', 'high')
assert.ok(!found.some((f) => f.file === '.env.example' || f.file.includes('.test.')), 'examples and tests are skipped')
assert.equal(found[0].level, 'high')
assert.ok(!securityCheck({}, analyze({}), { env: ['.env.local'], gitignore: '*.local' }).length, '*.local covers .env.local')
assert.ok(securityCheck({}, analyze({}), { env: ['.env'], gitignore: null })[0].title.includes('.gitignore가 없음'))

{ // sign-up, login and order inputs
  const shop = {
    'src/Admin.jsx': "export default () => localStorage.getItem('role') === 'admin' ? <p>admin</p> : null",
    'api/signup.js': "app.post('/signup', async (req, res) => { await User.create(req.body); db.query(`INSERT INTO users VALUES ('${req.body.name}', '${req.body.password}')`) })",
    'api/login.js': "const user = await User.findOne(req.body)\nconst u2 = await User.findOne({ password: req.body.password })\ndb.query(\"SELECT * FROM users WHERE id='\" + id + \"'\")",
    'api/order.js': "const total = req.body.price * req.body.quantity",
    'api/cart.js': "const q = Number(req.body.quantity)\nif (!Number.isInteger(q) || q < 1) throw 400",
    'app.py': "user = User(**request.json)",
  }
  const r = securityCheck(shop, analyze(shop))
  const hit = (file, title, level) => assert.ok(r.some((f) => f.file === file && f.title.includes(title) && f.level === level), `${file}: ${title} (${level})`)
  hit('src/Admin.jsx', '브라우저 저장소', 'high')
  hit('src/Admin.jsx', '브라우저에만', 'high') // no server file mentions admin
  hit('api/signup.js', '통째로 저장', 'high')
  hit('api/signup.js', 'SQL', 'mid')
  hit('api/signup.js', '해시', 'mid')
  hit('api/login.js', 'DB 조건으로 사용', 'high')
  hit('api/login.js', '입력값을 그대로 DB 조건', 'mid')
  assert.equal(r.filter((f) => f.file === 'api/login.js' && f.title.includes('SQL')).length, 1)
  hit('api/order.js', '가격', 'high')
  hit('api/order.js', '수량', 'mid')
  assert.ok(!r.some((f) => f.file === 'api/cart.js'), 'a checked quantity is fine')
  hit('app.py', '통째로 저장', 'high')
  { // false alarms seen on real projects
    const real = {
      'src/Login.jsx': 'export default () => <input autoComplete={a ? "current-password" : "new-password"} />',
      'api/posts.js': "db.prepare('UPDATE posts SET views=views+1 WHERE id=? RETURNING ' + cols).get(id)",
      'src/ui.jsx': 'a.innerHTML = x\nb.innerHTML = y\nc.innerHTML = z',
    }
    const r3 = securityCheck(real, analyze(real))
    assert.deepEqual(r3.map((f) => [f.file, f.more]), [['src/ui.jsx', 2]]) // only the innerHTML item, merged
  }
  const safe = { ...shop, 'api/auth.js': "import bcrypt from 'bcrypt'\nif (user.role !== 'admin') throw 403" }
  const r2 = securityCheck(safe, analyze(safe))
  assert.ok(!r2.some((f) => f.title.includes('해시') || f.title.includes('브라우저에만')), 'server-side admin check and hashing clear those two')
}

// Code Map itself keeps its key on the server, so it must come out clean.
const root = path.resolve(import.meta.dirname, '..')
const own = {}
for (const dir of ['src', 'api', 'server']) for (const f of fs.readdirSync(path.join(root, dir))) if (/\.(jsx?)$/.test(f)) own[`${dir}/${f}`] = fs.readFileSync(path.join(root, dir, f), 'utf8')
const self = securityCheck(own, analyze(own), { env: ['.env.local'], gitignore: fs.readFileSync(path.join(root, '.gitignore'), 'utf8') })
assert.deepEqual(self, [], JSON.stringify(self, null, 1))
console.log('security tests passed')
