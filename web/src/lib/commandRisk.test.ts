import { describe, expect, it } from 'vitest'
import { commandRisk } from './commandRisk'

const risky = [
  'rm -rf build',
  'rm -f a.txt',
  'sudo rm -r /var/tmp/x',
  'env FOO=1 rm -fr dist',
  'cd app && find . -name "*.o" -delete',
  'git reset --hard HEAD~1',
  'git -C repo clean -fdx',
  'git push --force origin main',
  'git push -f',
  'git checkout -- src/a.ts',
  'dd if=/dev/zero of=disk.img bs=1M',
  'mkfs.ext4 /dev/sdz1',
  'truncate -s 0 app.log',
  'shred -u secret.bin',
  'psql -c "DROP TABLE users"',
  'sqlite3 db.sqlite <<SQL\ntruncate table logs;\nSQL',
  'terraform destroy -auto-approve',
  'kubectl -n staging delete pod web-1',
  'docker system prune -af',
  'docker rm -fv web',
  'ls | xargs rm -rf',
  "bash -c 'rm -rf cache'",
  'echo start\nrm -rf out\necho done',
]

const safe = [
  'ls -la',
  'rm a.txt',
  'echo "rm -rf /"',
  "grep -n 'git reset --hard' notes.md",
  'ls # rm -rf /',
  "cat > run.sh <<'EOF'\nrm -rf build\nEOF",
  "python3 - <<'E'\nimport os\nprint('terraform destroy')\nE",
  'git push origin main',
  'git checkout -b feature',
  'git clean -n',
  'git reset HEAD file',
  'docker ps',
  'find . -name "*.o"',
  'terraform plan',
  'kubectl get pods',
  'printf "DROP TABLE x" > a.sql',
]

describe('commandRisk', () => {
  it.each(risky)('消す・戻せない命令を見つける：%s', (command) => {
    expect(commandRisk(command)?.title).toBe('ファイルを消す命令が入っています')
  })

  it.each(safe)('引用符・ヒアドキュメント・echo・コメントの中は数えない：%s', (command) => {
    expect(commandRisk(command)).toBeNull()
  })

  it('該当の1行を返す', () => {
    expect(commandRisk('cd app\n  sudo rm -rf out  \nls')?.detail).toBe('sudo rm -rf out')
  })
})
