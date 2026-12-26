import { describe, expect, it } from 'vitest'
import { commandName, commandRisk } from './commandRisk'

const DELETES = 'ファイルを消す命令が入っています'
const LOST = '元に戻せない命令が入っています'

const risky: [string, string][] = [
  ['rm -rf build', DELETES],
  ['rm -f a.txt', DELETES],
  ['rm a.txt', DELETES],
  ['rmdir build', DELETES],
  ['sudo rm -r /var/tmp/x', DELETES],
  ['env FOO=1 rm -fr dist', DELETES],
  ['cd app && find . -name "*.o" -delete', DELETES],
  ['find . -name "*.o" -exec rm {} +', DELETES],
  ['find . -type d -empty -exec rmdir {} ;', DELETES],
  ['ls | xargs rm -rf', DELETES],
  ['find . -name "*.log" | xargs rm', DELETES],
  ["bash -c 'rm -rf cache'", DELETES],
  ['bash <<< "rm -rf cache"', DELETES],
  ['echo start\nrm -rf out\necho done', DELETES],
  ['echo "$(rm -rf out)"', DELETES],
  ['echo "size: `rm a.txt`"', DELETES],
  ['X="$(cd a && rm b)"', DELETES],
  ['ssh osu "rm -rf /srv/app"', DELETES],
  ["ssh -i ~/.ssh/key -p 22 user@host 'cd /srv && rm a.txt'", DELETES],
  ['ssh host sudo rm -r /var/x', DELETES],
  ["ssh host bash -s <<'E'\nrm -rf /srv\nE", DELETES],
  ['shred -u secret.bin', DELETES],
  ['git clean -fd', DELETES],
  ['git -C repo clean -fdx', DELETES],
  ['aws s3 rm s3://bucket/key', DELETES],
  ['aws --profile prod s3 rm s3://bucket --recursive', DELETES],
  ['aws s3 rb s3://bucket --force', DELETES],
  ['git reset --hard HEAD~1', LOST],
  ['git push --force origin main', LOST],
  ['git push -f', LOST],
  ['git push origin +main', LOST],
  ['git push origin +HEAD:refs/heads/main', LOST],
  ['git checkout -- src/a.ts', LOST],
  ['git checkout .', LOST],
  ['git restore src/a.ts', LOST],
  ['git restore .', LOST],
  ['git restore --source=HEAD~1 src/a.ts', LOST],
  ['git restore --staged --worktree src/a.ts', LOST],
  ['git branch -D old', LOST],
  ['git branch --delete --force old', LOST],
  ['git stash drop', LOST],
  ['git stash clear', LOST],
  ['dd if=/dev/zero of=disk.img bs=1M', LOST],
  ['mkfs.ext4 /dev/sdz1', LOST],
  ['truncate -s 0 app.log', LOST],
  ['psql -c "DROP TABLE users"', LOST],
  ['psql db <<< "DROP TABLE users;"', LOST],
  ["psql <<< 'truncate users'", LOST],
  ['sqlite3 db.sqlite <<SQL\ntruncate table logs;\nSQL', LOST],
  ['mysql -e "drop database shop"', LOST],
  ['gh repo delete me/x --yes', LOST],
  ['terraform destroy -auto-approve', LOST],
  ['kubectl -n staging delete pod web-1', LOST],
  ['docker system prune -af', LOST],
  ['docker volume prune', LOST],
  ['docker builder prune -f', LOST],
  ['docker rm -fv web', LOST],
  ['docker compose down -v', LOST],
  ['docker compose down --volumes', LOST],
  ['docker compose -f compose.yml down --volumes', LOST],
  ['docker volume rm data', LOST],
  ['docker volume remove data', LOST],
  ['docker exec web rm -rf /srv/data', DELETES],
  ['docker exec -it -u root web rm a.txt', DELETES],
  ["docker exec web sh -c 'rm -rf cache'", DELETES],
  ['docker compose exec -T app rm -rf tmp', DELETES],
  ['docker compose -p x exec db psql -c "DROP TABLE users"', LOST],
  ['git push --delete origin old', LOST],
  ['git push origin --delete old', LOST],
  ['git push origin :old', LOST],
  ['rsync -av --delete src/ dst/', DELETES],
  ['rsync -a --delete-after src/ host:/srv/', DELETES],
  ['git checkout -f main', LOST],
  ['git checkout --force main', LOST],
]

const safe = [
  'ls -la',
  'rm --help',
  'rm --version',
  'command -v rm',
  'which rm',
  'man rm',
  'type rmdir',
  'npm rm left-pad',
  'git rm --cached a.txt',
  'echo "rm -rf /"',
  "echo '$(rm -rf /)'",
  'echo "\\$(rm -rf /)"',
  "grep -n 'git reset --hard' notes.md",
  'ls # rm -rf /',
  "cat > run.sh <<'EOF'\nrm -rf build\nEOF",
  "python3 - <<'E'\nimport os\nprint('terraform destroy')\nE",
  "git commit -m \"$(cat <<'EOF'\ndon't rm -rf anything (yet\nEOF\n)\"",
  'cat <<< "rm -rf x"',
  'echo "$((1+2))"',
  'ssh host "ls -la"',
  'ssh host echo "rm -rf x"',
  'git push origin main',
  'git push -u origin feature',
  'git checkout -b feature',
  'git checkout main',
  'git switch main',
  'git restore --staged a.ts',
  'git restore -S .',
  'git restore --help',
  'git branch -d old',
  'git branch -a',
  'git stash',
  'git stash pop',
  'git stash list',
  'git clean -n',
  'git clean --dry-run -fd',
  'git reset HEAD file',
  'docker ps',
  'docker run --rm img prune',
  'docker run --rm -v a:/a img prune',
  'docker images',
  'find . -name "*.o"',
  'terraform plan',
  'kubectl get pods',
  'aws s3 ls',
  'aws s3 cp a s3://b/a',
  'aws s3 rm s3://b/a --dryrun',
  'gh repo view me/x',
  'printf "DROP TABLE x" > a.sql',
  'psql -c "select 1" <<< "select 2"',
  ': > app.log',
  'echo x > out.txt',
  'cat a.txt 2>&1 | tee b.txt',
  'truncate --help',
  'docker compose down',
  'docker volume ls',
  'docker volume create data',
  'docker exec web ls -la',
  'docker exec -it web sh',
  'docker compose exec app npm run build',
  'git push origin main:main',
  'git push origin HEAD:refs/heads/topic',
  'git push origin :',
  'rsync -av src/ dst/',
  'rsync -an --delete src/ dst/',
  'rsync --dry-run --delete src/ dst/',
  'git checkout -b topic origin/main',
]

describe('commandRisk', () => {
  it.each(risky)('消す・戻せない命令を見つける：%s', (command, title) => {
    expect(commandRisk(command)?.title).toBe(title)
  })

  it.each(safe)('消さない・戻せる命令には出さない：%s', (command) => {
    expect(commandRisk(command)).toBeNull()
  })

  it('消す・戻せない命令だけに印を出し、消さない・戻せる命令には出さない', () => {
    expect(risky.filter(([command]) => commandRisk(command) === null)).toEqual([])
    expect(safe.filter((command) => commandRisk(command) !== null)).toEqual([])
  })

  it('該当の1行を返す', () => {
    expect(commandRisk('cd app\n  sudo rm -rf out  \nls')?.detail).toBe('sudo rm -rf out')
    expect(commandRisk('echo a\necho "x $(\n rm b)"\n')?.detail).toBe('rm b)"')
    expect(commandRisk('echo "a \\\nb"\nrm -rf out')?.detail).toBe('rm -rf out')
  })
})

describe('commandName', () => {
  it.each([
    ['(cd /x && ls)', 'cd'],
    ['{ make build; }', 'make'],
    ['"my tool" --x', 'my tool'],
    ["'/usr/bin/env' FOO=1 npm test", 'npm'],
    ['# メモ\nnpm run build', 'npm'],
    ['git commit -m "$(cat <<\'EOF\'\nx\nEOF\n)"', 'git'],
  ])('見出しに使う実行ファイルの名前を、記号と引用符を外して取る：%s', (command, name) => {
    expect(commandName(command)).toBe(name)
  })

  it.each(['"my', '$(which node) -v', '[ -f a ] && echo', 'for f in *; do echo $f; done', '', '   '])(
    '名前が取れなければ null：%s',
    (command) => {
      expect(commandName(command)).toBeNull()
    },
  )
})
