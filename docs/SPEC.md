# MinimalGit for Orca

Orca 오른쪽 사이드바에 커밋 그래프를 보여주고, 그 위에서 자주 쓰는 branch·tag·worktree·레포 설정 작업과 merge·rebase 같은 히스토리 작업을 하는 플러그인이다. 기존 플러그인(git-control)은 기능이 너무 많고, 정작 체크아웃하지 않은 branch나 tag를 바로 푸시하는 기능이 불편하거나 없어서 새로 만든다. 로컬 레포와 SSH로 연결된 원격 레포에서 똑같이 동작한다.

**핵심 원칙**

1. 작업 파일을 바꾸는 동작(체크아웃, 현재 브랜치 최신화, merge, rebase, cherry-pick, revert, stash, discard)은 사용자가 직접 고를 때만 일어난다. stage와 커밋은 작업 파일을 바꾸지 않는다. 푸시, tag, 브랜치 관리에는 체크아웃을 요구하지 않는다.
2. Git이 지원하는 동작만 제공한다. Git에 없는 "tag 변경"이나 "원격 브랜치 이름 변경"을 여러 명령으로 흉내 내지 않는다.
3. 꼭 필요한 것만 담는다. 커밋은 파일 단위로 골라 만드는 것까지 하고(FR-14), diff, PR/MR, CI 화면은 범위 밖이다. 검토했지만 아직 넣지 않은 기능은 "이후 후보"에 둔다.

## Tech Stack

- Language: TypeScript (strict), Node.js 26, pnpm 12.30.1 (`packageManager`로 고정)
- Framework: React 19 + Vite 8. 패널과 워커를 각각 번들하고 결과물 `dist/`를 커밋한다
- Graph rendering: 레인 배치(커밋마다 몇 번째 세로줄에 놓고 부모와 어떤 선으로 이을지)는 직접 작성한 순수 TypeScript 함수로 계산하고, 그 결과를 React 컴포넌트가 SVG로 그린다. 그래프·가상 스크롤 라이브러리는 쓰지 않는다
- Git: 시스템 `git` 2.36 이상 (`git worktree list --porcelain -z` 기준). Git 라이브러리는 쓰지 않는다
- SSH: 시스템 `ssh`(OpenSSH). SSH 라이브러리는 쓰지 않는다
- Plugin platform: Orca plugin manifest format 2, `pluginApi: 1`, `execution: "trusted-worker"`, `engines.orca: ">=1.4.248"`(`workspace:write` 기준). 더 새로운 필드나 API를 쓰면 그 "Since"에 맞춰 올린다
- Database: 없음
- Messaging: 없음
- Testing: Vitest + Testing Library(단위·컴포넌트·워커), Playwright(Chromium, dev host 대상 E2E)
- Mocking: Vitest `vi`, `orca/testing`의 `mountWorker`·`mockHost`. 실행 코드가 Orca CLI에만 있어 Vitest에서는 `test/orcaTesting.ts` 대역으로 연결한다
- CI: GitHub Actions. `Check`(포맷 검사, lint, typecheck)와 `Test`(단위 테스트) 두 job이고, 구성은 DiagramPad의 `ci.yml`을 따른다
- License: MIT, 공개 레포 `byron1st/minimal-git-orca-plugin`

## Architecture

### Context

```
 ┌──────┐  그래프 보기, branch·tag·설정 작업
 │ 사용자 │ ───────────────┐
 └──────┘                ▼
 ┌─────────────────────────────────────────────┐
 │ Orca desktop app (이 Mac)                    │
 │  ├─ 오른쪽 사이드바: MinimalGit 패널 (HTML)    │
 │  │      │ plugin.request / panels.post        │
 │  │      ▼                                     │
 │  └─ MinimalGit 워커 (Node) ── orca CLI, host API (작업 공간 조회·이동, 파일 열기)
 └─────────┬──────────────────────┬────────────┘
           │ spawn git            │ spawn ssh
           ▼                      ▼
   ┌───────────────┐     ┌──────────────────────────┐
   │ 로컬 레포       │     │ SSH 서버의 레포             │
   │ (worktree 포함)│     │ 그 서버의 git으로 실행       │
   └───────┬───────┘     └────────────┬─────────────┘
           │ fetch / push             │ fetch / push (서버의 Git 로그인)
           ▼                          ▼
      ┌──────────────────────────────────────┐
      │ Git remote: GitHub, GitLab(자체 호스팅 포함) │
      └──────────────────────────────────────┘
 ┌──────────────┐
 │ 에이전트·터미널  │ ── 같은 레포를 바꿈 → 주기적 확인으로 감지 (FR-2)
 └──────────────┘
```

- GitHub와 GitLab은 일반 Git remote로만 다룬다. API, 토큰, `gh`·`glab`, 웹 링크는 쓰지 않는다. 다른 Git 서버를 막지는 않지만 확인 대상은 이 둘이다.
- 인증은 Git을 실행하는 컴퓨터에 이미 설정된 것(SSH 키, credential helper)을 그대로 쓴다.

### Runtime

- **배포 단위:** Git 레포 하나 = 플러그인 하나. 설치할 때 빌드하지 않으므로 `dist/`를 커밋한다. 설치 키는 `byron1st.minimal-git`이다.
- **패널:** `contributes.panels` 하나(`id: "graph"`, `icon: "branch"`, `ui: "html"`, `entry: "dist/panel/index.html"`). `whenHidden`은 기본값 `close`라서, 숨기면 페이지가 닫히고 주기적 확인도 멈춘다.
- **워커:** `main: "dist/worker/main.mjs"`. 원격 레포를 볼 때도 항상 이 Mac에서 돈다. 놀고 있으면 Orca가 멈췄다가 다음 요청에 다시 켜므로, 메모리 상태가 사라져도 문제없어야 한다.
- **통신:** 패널은 `orca.plugin.request(name, input)`으로 워커를 부른다. 이름과 타입은 `src/protocol.ts`에 한 번만 선언한다. 응답은 1 MiB, 요청 시간은 최대 120초가 한도다. 한도를 넘을 목록은 잘라서 보내고 잘렸다고 표시한다.
- **capability:** `workspace:read`(작업 공간 조회), `workspace:write`(작업 공간 이동, 파일 열기), `settings:own`(보기 설정 저장).

**작업 공간 → 실행 위치 결정**

패널은 `workspace.changed` 이벤트로 포커스된 작업 공간을 따라간다. Orca는 페어링된 서버 작업 공간의 id를 패널에 주지 않고 워커에만 준다. 그래서 이벤트에 id가 없으면 패널이 `workspace.focused`로 묻고, 워커가 `workspace.readContext`로 읽은 id를 답한다. 작업 공간의 경로와 호스트는 워커가 찾는다.

| `hostId` | 경로를 찾는 곳 | Git 실행 |
|---|---|---|
| `local` 또는 null | `workspace.list` | 이 Mac에서 `git` |
| `ssh:<target id>` | `workspace.list` | `orca host list --json`의 이름으로 `ssh` 접속 후 서버의 `git` |
| `runtime:<environment id>` | `orca worktree list --json --environment <id>` | `orca environment list --json`의 `orcadDeployment.sshTargetId`를 SSH 호스트로 바꿔 위와 같이 실행 |

- 페어링된 Orca 서버(`runtime:`)의 작업 공간은 `workspace.list`에 나오지 않아 CLI로 따로 읽는다(git-control의 구현에서 확인). `sshTargetId`가 없으면 지원하지 않는 서버라고 안내한다.
- `orca environment list` 출력에는 페어링 정보가 들어 있으므로 필요한 필드만 읽고 로그에 남기지 않는다.

**SSH 실행**

- `ssh -o BatchMode=yes -o ConnectTimeout=15 -o ControlMaster=auto -o ControlPersist=300 -o ControlPath=<짧은 경로>/%C <host> <명령>`. 호스트마다 연결 하나를 재사용한다. 연결은 별도의 `ssh … true`가 먼저 열고, 명령은 `ControlMaster=no`로 그 연결을 쓴다. 끊긴 연결을 알아채도록 `ServerAliveInterval=15`, `ServerAliveCountMax=4`를 주고, 사용자 SSH 설정의 포트 포워딩, `RemoteCommand`, TTY 요청은 끈다. 응답이 없으면 다음 명령이 새 연결을 쓰도록 `ssh -O stop`을 부른다.
- 비밀번호나 호스트 키 확인을 물어야 하는 서버는 지원하지 않는다. 실패하면 원인과 터미널에서 확인할 명령(`ssh -o BatchMode=yes <host> true`)을 보여준다.
- 원격 명령은 인자마다 POSIX 셸 quoting을 거친다. 원격 서버에는 아무것도 설치하지 않는다. Git 출력 앞에 표시 문자열을 찍어 로그인 셸이 출력한 글과 구분한다.

**Git 실행 공통**

- 셸을 거치지 않고 인자 배열로 실행한다. 환경 변수는 `GIT_TERMINAL_PROMPT=0`, `LC_ALL=C`, 읽기 명령에는 `GIT_OPTIONAL_LOCKS=0`을 더한다. 로그인 창이 뜨지 않도록 `GIT_ASKPASS`, `SSH_ASKPASS_REQUIRE`, `GCM_INTERACTIVE`도 끈다. 읽기와 로컬 쓰기에는 `GIT_NO_LAZY_FETCH=1`을 더해 partial clone이 몰래 remote에 접속하지 않게 한다.
- 쓰기 작업은 레포(공용 `.git` 폴더) 하나당 한 번에 하나만 실행한다. 차례를 너무 오래 기다리면 `repo_locked`로 답한다. 읽기는 동시에 해도 된다.
- 제한 시간: 읽기 30초, fetch·push와 로컬 쓰기는 차례를 기다린 시간까지 합쳐 110초. 작업 파일을 바꾸는 명령은 도중에 끊지 않는다. 110초가 지나면 "결과를 아직 모른다"고 답하고 Git은 끝까지 돌게 둔다.
- 시간 초과나 끊긴 연결로 쓰기의 끝을 보지 못하면 실패나 취소로 알리지 않고, 결과를 모른다(`unsettled`)고 알린다.
- 쓰기 작업이 끝나면 성공이든 실패든 상태를 다시 읽어 화면을 맞춘다.

### Code / Module

```
orca-plugin.json          # manifest (panel, main, settings, capabilities)
dist/                     # 빌드 결과물 (커밋): panel/, worker/main.mjs
docs/SPEC.md              # 이 문서
src/
  protocol.ts             # 패널 ↔ 워커 요청·응답 타입 (유일한 계약)
  worker/
    main.ts               # activate(orca): 요청 핸들러 등록만 한다
    workspaces.ts         # 포커스된 작업 공간 → Repo(Runner, 폴더, 공용 .git 폴더)
    orcaCli.ts            # orca CLI 찾기와 JSON 호출
    exec/                 # Runner 인터페이스, local.ts(spawn), ssh.ts(연결 재사용·quoting)
    git/                  # 기능별 Git 명령과 출력 파서: log, refs, branch, tag, push, switch, update, remote, worktree, config, changes, discard, commitStaged 등
    errors.ts             # Git·SSH 실패 → AppError 코드
  graph/
    layout.ts             # 커밋 목록 → 레인·선 좌표 (순수 함수)
  panel/
    host/                 # window.orca를 만지는 유일한 계층: orcaHost.ts, devHost.ts, types.ts
    components/           # GraphView, CommitRow, RefLabel, CommitDetail, ChangesView, 메뉴, 확인 창, SettingsView, Toasts
    state/                # 불러오기, 주기적 확인, 작업 실행 상태
    styles/
```

의존 방향: `panel → protocol, graph`, `worker → protocol`. `panel`과 `worker`는 서로 import하지 않는다. `worker/git`은 `Runner`만 알고, 로컬인지 SSH인지 모른다. `graph`는 아무것도 모른다.

## Conventions

- TypeScript `strict`, `any` 금지(테스트 포함). 모르는 값은 `unknown`으로 받아 좁힌다.
- Error handling: 예외를 삼키지 않는다. 워커는 예상한 실패를 던지지 않고 아래 형태의 정상 응답으로 돌려준다. Orca는 던진 오류의 `code`가 자기 코드가 아니면 `action_failed`로 바꾸고 `detail`도 전달하지 않기 때문이다. 성공은 `{ "ok": true, "value": … }`이다. 패널은 `message`를 토스트나 확인 창에 보여주며 Git 원문은 펼쳐 볼 수 있게 한다. 모르는 실패는 `git_failed`로 다룬다. 패널의 버그로만 생기는 잘못된 입력은 `invalid_params`로 던진다.

  ```json
  {
    "ok": false,
    "error": {
      "code": "push_rejected_non_ff",
      "message": "origin has commits that feature-x does not have.",
      "detail": "! refs/heads/feature-x:refs/heads/feature-x [rejected] (non-fast-forward)"
    }
  }
  ```

  작업은 됐지만 일부가 남았으면 성공에 같은 형태의 `warning`을 붙인다. 결과를 모르는 실패에는 `unsettled: true`가 있다. 사용자가 본 뒤로 대상이 바뀐 경우(`moved`), 기록이 갈라진 경우(`diverged`)처럼 다음 행동을 고를 수 있는 것은 오류가 아니라 결과로 돌려준다.

- 오류 코드: `not_a_repo`, `git_missing`, `host_unreachable`, `host_unsupported`, `auth_failed`, `timeout`, `invalid_name`, `ref_exists`, `ref_checked_out`, `dirty_conflict`, `push_rejected_non_ff`, `push_rejected_remote`, `lease_stale`, `tag_exists_remote`, `repo_locked`, `git_failed`
- Logging: 워커는 `orca.log`, 패널은 `console.error`. `orca plugin logs byron1st.minimal-git`(개발용으로 불러왔을 때는 `local.minimal-git`)으로 본다. 로깅 라이브러리는 쓰지 않는다.
- 비밀 정보: remote URL에 든 사용자 정보(`https://user:token@…`)는 화면, 로그, 오류 메시지에서 항상 `***`로 가린다. 사용자 이름만 있는 URL(`ssh://git@…`)도 가리고, `git@host:path` 형식은 그대로 보인다.
- ref 이름: 사용자가 넣은 이름은 `git check-ref-format`으로 검사한다. Git에 넘길 때는 `refs/heads/…`, `refs/tags/…` 전체 이름을 쓰고, 짧은 이름을 받는 명령에는 `--`를 붙이거나 `-`로 시작하는 이름을 거부한다.
- Git 출력은 `--porcelain`, `--format`, `-z`처럼 기계가 읽는 형식으로만 해석한다. 사람용 문구는 판단 근거로 쓰지 않는다. 형식이 없는 실패와 경고(`git switch`, `git merge`, `git fetch`, `git push`, `git branch`, `git tag`, `git config`, `git remote`, `ssh` 등)만 예외이고, 이때는 `LC_ALL=C`를 전제로 한다. 가능하면 문구 대신 명령이 끝난 뒤의 상태를 읽어 판단한다.
- Auth: 자격 증명을 묻거나 저장하지 않는다.
- 화면 문구는 영어, SPEC은 한국어, 코드와 `AGENTS.md`는 영어로 쓴다.
- 색과 글꼴은 `--orca-*` 변수만 쓴다. 그래프 레인 색과 경고색만 라이트·다크 값을 따로 둔다. Orca에 해당 변수가 없기 때문이다.
- 파일 이름: 컴포넌트는 `PascalCase.tsx`, 나머지는 `camelCase.ts`. 테스트는 소스 옆에 `*.test.ts(x)`로 두고, 패널과 워커를 함께 띄우는 테스트만 `test/`에 둔다.
- 소스를 바꾸면 같은 커밋에 `pnpm build` 결과를 넣는다.

## Functional Requirements

### FR-1: 포커스된 작업 공간의 레포 표시

지금 보고 있는 Orca 작업 공간의 레포를 패널에 띄운다. 레포를 고르거나 고정하는 UI는 없다.

- Input: `workspace.changed`. 이벤트에 id가 없으면 워커의 `workspace.focused` 응답
- Output: 레포 이름, 현재 브랜치(또는 detached 커밋), 호스트 이름(원격일 때), 그래프
- Business rules:
  - 작업 공간을 바꾸면 그 레포로 바꾼다. 늦게 도착한 이전 레포의 응답은 버린다.
  - 같은 레포(공용 `.git` 폴더와 호스트가 같음)의 다른 worktree로 옮기면 그래프와 스크롤 위치를 유지하고 현재 위치 표시만 바꾼다.
  - 로컬, SSH 호스트, 페어링된 Orca 서버를 모두 지원한다.
- Edge cases:
  - 포커스된 작업 공간이 없거나 Orca가 아직 조회하지 못함(서버에 연결하는 중일 때 등): 보여줄 작업 공간이 없다는 안내 문구만 보인다. Git 레포가 아니라고 하지 않는다.
  - Git 레포가 아님: 안내 문구만 보인다.
  - 커밋이 하나도 없는 레포: 빈 상태를 보이고 설정 화면은 쓸 수 있다.
  - 서버에 접속할 수 없음: 원인, 확인할 명령, 다시 시도 버튼을 보인다. 버튼을 누르면 바로 접속한다.
  - 접속에 실패한 뒤에 온 작업 공간 이벤트: 자동 확인(FR-2)과 같은 간격이 지나야 다시 접속하고, 연속으로 실패할수록 간격을 최대 5분까지 늘린다. 간격이 끝나기 전에 온 이벤트는 버리지 않고, 간격이 끝나면 접속해 열릴 때까지 되풀이한다. 간격은 작업 공간마다 패널이 닫힐 때까지 기억하므로 다른 작업 공간에 갔다가 돌아와도 줄지 않는다. 그동안은 마지막 실패 화면을 보인다. 접속과 무관한 실패는 이벤트가 올 때마다 다시 연다.
  - 서버에 `git`이 없거나 버전이 낮음: 필요한 버전을 알려준다. 버전은 레포를 열 때만 확인한다.

### FR-2: 커밋 그래프와 갱신

커밋 관계를 선으로 그리고, branch·tag·worktree 이름표를 붙인다.

- Input: 레포, 불러온 커밋 수, 보기 설정
- Output: 커밋 행(그래프 레인, 이름표, 제목, 작성자, 상대 시간)
- Business rules:
  - 로컬 브랜치, 원격 브랜치, tag, 각 worktree의 HEAD에서 닿는 커밋을 모두 보인다. stash는 그래프가 아니라 stash 목록(FR-12)에서 보인다.
  - 최근 커밋부터 300개씩 불러오고, 스크롤이 끝에 가까워지면 이어서 불러온다. 아직 불러오지 않은 커밋으로 이동할 때는 1,000개씩 불러온다. 화면에 보이는 행만 그린다.
  - 이름표는 현재 브랜치, 로컬 브랜치, 원격 브랜치, tag를 모양으로 구분한다. 로컬 브랜치에는 연결된 원격 브랜치보다 앞선 수와 뒤처진 수를 보인다. 폭이 모자라면 첫 이름표와 나머지 개수(`+N`)만 보인다.
  - 원격 브랜치와 tag 이름표는 각각 숨길 수 있다. 숨긴 상태는 플러그인 설정에 남는다.
  - 현재 worktree에 커밋하지 않은 변경이 있으면 맨 위에 "Uncommitted changes (N)" 행을 보인다. 누르면 Uncommitted changes 화면(FR-14)을 연다. N은 파일 수이고, 새 폴더 안의 파일도 하나씩 센다. 이름을 바꾼 파일은 지워진 파일과 새 파일로 보아 2로 센다.
  - **찾기:** 커밋 메시지, 해시, branch·tag 이름으로 찾는다. 해시는 앞에서부터 4글자 이상일 때 찾고, 작성자는 찾지 않는다. 아직 불러오지 않은 커밋도 찾는다.
  - **자동 확인:** 패널이 보이는 동안 HEAD, ref, worktree 목록, remote 목록, 변경된 파일마다의 상태(경로, stage된 내용, stage되지 않은 변경이 있는지), 진행 중인 작업(FR-11), stash 목록(FR-12)이 달라졌는지만 확인하고, 달라졌을 때만 다시 불러온다. 간격은 로컬 3초, 원격 10초다. 앞선 확인이 끝나야 다음 확인을 시작하고, 적어도 그 확인에 걸린 시간의 10배를 쉰다(최대 5분. 서버에 접속하지 못했을 때는 빼고). 새 파일을 하나씩 세려면 추적하지 않는 폴더 안까지 읽어야 해서, 무시하지 않은 새 파일이 아주 많은 레포에서는 확인이 느려진다. 서버에 접속하지 못하면 간격을 최대 5분까지 늘린다. 이 확인은 Git remote에 접속하지 않는다.
  - **새로고침 버튼:** 모든 remote를 fetch한 뒤 다시 불러온다. `git fetch --prune --no-prune-tags --tags <remote>`를 쓰므로 원격에서 지워진 브랜치는 목록에서 사라지고, 로컬에만 있는 tag는 레포 설정과 상관없이 남는다. 레포에 설정된 refspec이 로컬 브랜치나 tag를 덮어쓰게 되어 있으면 덮어쓰지 않도록 고쳐서 실행하고, 원격 추적 브랜치만 정리한다. submodule은 fetch하지 않는다.
  - **원격 tag 상태:** Git은 원격 tag 목록을 로컬에 기록하지 않는다. 새로고침할 때 `git ls-remote --tags <remote>`를 함께 읽어 tag가 원격에 있는지, 같은 대상인지 표시한다. 비교 대상은 remote 하나로, 현재 브랜치에 연결된 remote, `origin`, 첫 번째 remote 순으로 정한다. 아직 읽지 않았거나 그 remote의 주소가 바뀌었으면 "모름"으로 표시한다. remote가 없으면 표시하지 않는다.
- Edge cases:
  - remote 하나가 실패해도 나머지는 계속하고, 실패한 remote만 알린다. fetch는 됐지만 tag 목록만 읽지 못한 경우는 따로 알린다.
  - 로컬과 원격의 같은 이름 tag가 서로 다르면 fetch가 그 tag를 거부하고 종료 코드 1을 낸다. 전체 실패로 보지 않고 그 tag에 "원격과 다름"을 표시한다.
  - shallow clone은 끊긴 지점까지만 그린다.
  - 자동 확인이 실패하면 마지막 화면을 유지하고 낡은 상태임을 표시한다. 토스트를 반복하지 않는다.

### FR-3: 커밋 상세

커밋을 누르면 정보와 바뀐 파일 목록을 보인다.

- Input: 커밋 해시
- Output: 전체 메시지, 작성자·커미터와 날짜, 전체 해시(복사 가능), 부모 커밋(누르면 이동), 붙어 있는 branch·tag, 바뀐 파일과 추가·삭제 줄 수
- Business rules:
  - 파일 내용(diff)은 보이지 않는다.
  - 병합 커밋은 첫 번째 부모와 비교한 목록을 보인다.
  - branch·tag 만들기, 체크아웃 같은 작업을 우클릭 메뉴와 상세 화면의 버튼에서 똑같이 쓸 수 있다.
- Edge cases:
  - 바이너리 파일은 줄 수 대신 "binary"로 표시한다.
  - 파일이 500개를 넘으면 앞의 500개와 전체 개수만 보인다. 응답 한도 때문에 더 적게 보일 수 있다.
  - partial clone에서 로컬에 없는 내용은 받아오지 않고 "모름"으로 표시한다.

### FR-4: 브랜치 생성, 이름 변경, 삭제

- Input: 대상 ref 또는 커밋, 이름, 선택 사항
- Output: 바뀐 브랜치 목록, 실패 원인
- Business rules:
  - **생성:** 아무 커밋, 브랜치, tag에서나 만든다. 체크아웃하지 않는 것이 기본이고 "Create and switch"를 고를 수 있다. 만들 때는 원격 브랜치와 연결하지 않는다(`git branch --no-track`).
  - **이름 변경:** 로컬 브랜치만 바꾼다(`git branch -m`). 원격 브랜치는 그대로 남는다고 알린다.
  - **삭제:** 로컬만, 원격만, 둘 다 중에서 고른다. 원격은 연결된 remote(없으면 기본 remote)에 있는 같은 이름의 브랜치만 제시한다.
  - **로컬 삭제:** 다른 branch, 원격 브랜치, tag 어디에서도 닿지 않게 될 커밋이 있으면 목록을 보이고 다시 확인받는다. 없으면 바로 지운다. 목록은 최대 100개와 전체 개수를 보인다. 확인 창에 보인 커밋을 가리킬 때만 지우고(`git update-ref -d <ref> <sha>`), 그 브랜치의 설정(`branch.<name>`)도 함께 지운다.
  - **원격 삭제:** remote와 브랜치 이름, 닿지 않게 될 커밋을 보이고 항상 확인받는다. 확인 창에 보인 커밋을 `--force-with-lease=<ref>:<sha>`로 넘겨, 그 사이 누가 푸시했으면 `lease_stale`로 멈춘다.
  - "둘 다"는 원격을 먼저 지우고, 성공했을 때만 로컬을 지운다.
- Edge cases:
  - 어느 worktree에서든 체크아웃 중인 브랜치는 로컬 삭제를 막고 그 worktree를 알려준다. 리베이스나 bisect 중인 브랜치도 체크아웃 중으로 본다.
  - 이미 있는 이름, Git이 허용하지 않는 이름은 실행 전에 알려준다.
  - 원격에 이미 없는 브랜치를 지우면 원격 추적 정보만 정리하도록 fetch를 안내한다.

### FR-5: 브랜치 푸시

체크아웃 여부와 상관없이 고른 브랜치만 푸시한다.

- Input: 로컬 브랜치, remote
- Output: 성공 여부, 거부 원인
- Business rules:
  - `git push --porcelain <remote> refs/heads/<name>:refs/heads/<name>`. 항상 같은 이름의 원격 브랜치로 푸시한다. 사용자의 푸시 설정(`push.followTags`, submodule 푸시, mirror)과 상관없이 고른 ref 하나만 푸시한다.
  - remote가 하나면 묻지 않고 그대로 쓰고, 둘 이상이면 연결된 remote, `origin` 순으로 기본값을 정해 고르게 한다.
  - 원격에 같은 이름의 브랜치가 없던 첫 푸시에는 `-u`를 붙여 연결한다. 이름을 바꾼 뒤의 첫 푸시도 여기에 해당한다. 다른 upstream이 있었다면 바뀌었다고 알린다.
  - **강제 푸시:** 일반 푸시가 기록이 갈라져 거부됐을 때만 선택지로 나온다. 순서는 다음과 같다.
    1. 푸시 주소를 `git ls-remote`로 읽어 원격 브랜치의 현재 커밋(`<sha>`)을 얻고, 비교에 필요한 객체만 받는다.
    2. 원격에서 사라질 커밋을 보이고 확인받는다. shallow clone이면 개수가 어림값이라고 알린다. 로컬이 뒤처지기만 해서 푸시할 것이 없으면 강제 푸시 대신 그렇게 알리고 끝낸다.
    3. 확인 창에 보인 로컬 커밋을 `--force-with-lease=refs/heads/<name>:<sha>`로 푸시한다. 그 사이 원격이 바뀌었으면 `lease_stale`로 멈추고 1번부터 다시 하게 한다.
  - 조건 없는 `--force`는 어떤 경로로도 쓰지 않는다.
- Edge cases:
  - 보호 브랜치나 서버 hook이 거부하면(`push_rejected_remote`) 서버 메시지를 그대로 보이고 강제 푸시를 제안하지 않는다.
  - 푸시 주소가 여럿이고 서로 다른 커밋을 가리키면 강제 푸시를 거절한다.
  - `pre-push` hook은 건너뛰지 않는다. 실패하면 출력을 보인다.
  - remote가 없으면 설정 화면(FR-9)으로 안내한다.
  - remote가 하나이고 원격 추적 ref로 보아 푸시할 것이 없으면 메뉴의 푸시를 흐리게 한다. `pushurl`이 다른 저장소이면 추적 ref로는 그 저장소의 상태를 알 수 없어, 푸시할 것이 있어도 흐려질 수 있다.

### FR-6: 체크아웃과 브랜치 최신화

- Input: 브랜치, 원격 브랜치, tag 또는 커밋
- Output: 바뀐 현재 위치, 실패 원인
- Business rules:
  - **로컬 브랜치:** `git switch --no-overwrite-ignore <name>`. 커밋하지 않은 변경은 Git 기본 동작을 따른다. 충돌이 없으면 그대로 가지고 전환하고, 충돌하면 전환하지 않고 해당 파일을 보인다. `.gitignore`로 무시된 파일이 가로막아도 덮어쓰지 않고 멈춘다. 강제 전환과 자동 stash는 없다. 사용자가 stash를 직접 고를 수는 있다(FR-12).
  - **원격 브랜치:** 같은 이름의 로컬 브랜치를 만들어 연결하고 전환한다. 로컬 브랜치가 이미 있으면 그 브랜치로 전환하고, 원격과 다른 커밋이면 알린다. 전환은 됐지만 연결만 실패하면 경고로 알린다.
  - **tag, 커밋:** detached HEAD가 된다고 알리고 확인받은 뒤 `git switch --detach`를 실행한다.
  - **다른 worktree에서 쓰는 브랜치:** 전환하지 않고 그 작업 공간으로 이동할지 묻는다(FR-8).
  - **체크아웃 없이 최신화:** 체크아웃되지 않은 로컬 브랜치를 연결된 원격 브랜치 위치로 옮긴다. 원격 추적 ref로 먼저 fetch한 뒤, 브랜치가 여전히 체크아웃되지 않았고 사용자가 본 커밋에 있을 때만 `git update-ref <ref> <new> <old>`로 옮긴다. `git fetch`로 로컬 브랜치에 바로 받으면, 받는 동안 다른 곳에서 그 브랜치로 전환했을 때 작업 파일과 어긋난다. 로컬에만 있는 커밋이 있으면 옮기지 않고 앞선 수와 뒤처진 수를 보인다.
  - **현재 브랜치 최신화:** 연결된 원격 브랜치를 fetch한 뒤 방금 받은 커밋을 `git merge --ff-only --no-autostash --no-overwrite-ignore <sha>`로 당겨온다. 로컬에만 있는 커밋이 있으면 양쪽의 커밋 수를 보이고 멈춘다. 이때 merge나 rebase(FR-10)를 고를 수 있지만 자동으로 이어가지는 않는다. 커밋하지 않은 변경은 충돌하지 않으면 그대로 두고, 충돌하면 아무것도 바꾸지 않고 해당 파일을 보인다. 무시된 파일도 전환할 때처럼 덮어쓰지 않는다.
- Edge cases:
  - 다른 worktree에서 체크아웃 중인 브랜치는 최신화하지 않는다. 그 worktree의 파일과 어긋나기 때문이다. 대신 그 작업 공간으로 이동할지 묻는다(FR-8).
  - 연결된 원격 브랜치가 없으면 최신화를 끄고 설정 화면(FR-9)에서 연결하도록 안내한다.
  - merge, rebase, cherry-pick, revert가 진행 중이면 먼저 끝내거나 중단하도록 FR-11의 화면으로 안내한다. `git am`과 bisect는 터미널에서 끝내라고 안내한다.
  - Git이 파일을 바꾸다가 중간에 멈추면 되돌리지 않고, 무엇이 바뀌었는지 알린다.
  - 대상 커밋으로 가면 submodule 폴더가 지워지는 경우 전환과 최신화를 막는다. Git은 그 안의 내용까지 지운다.
  - 이름이 `-`나 `@`인 브랜치로는 전환할 수 없다. Git이 다른 뜻으로 읽는다.
  - 다른 Git 프로세스가 잠금 파일을 쥐고 있으면 `repo_locked`로 알린다. 잠금 파일은 지우지 않는다.

### FR-7: tag 생성, 삭제, 푸시

현재 브랜치와 상관없이 그래프의 어느 커밋에서나 tag를 다루고, 고른 tag만 푸시한다. tag 변경(이동, 이름, 메시지)은 제공하지 않는다. 필요하면 지우고 다시 만든다.

- Input: 커밋 또는 tag, 이름, 메시지(선택), remote
- Output: 바뀐 tag 목록, 실패 원인
- Business rules:
  - **생성:** 메시지를 쓰면 annotated, 비우면 lightweight tag다. lightweight tag는 서명할 수 없으므로 `tag.gpgSign`이 켜져 있어도 서명 없이 만든다. "Create and push"를 고를 수 있다.
  - **푸시:** `git push --porcelain <remote> refs/tags/<name>:refs/tags/<name>`. tag가 가리키는 커밋이 원격의 어느 브랜치에도 없어도 푸시된다. 모든 tag를 한꺼번에 푸시하는 기능은 없다.
  - **삭제:** 로컬만, 원격만, 둘 다 중에서 고른다. 원격 삭제는 remote와 이름을 보이고 항상 확인받는다. 대상 remote는 기본 remote 하나다. "둘 다"의 순서는 FR-4와 같다.
  - 원격에 같은 이름의 다른 tag가 있으면 덮어쓰지 않는다(`tag_exists_remote`). 원격 tag를 먼저 지우라고 안내한다.
- Edge cases:
  - 로컬에 같은 이름의 tag가 있으면 실행 전에 알려준다.
  - "Create and push"에서 푸시만 실패하면 로컬 tag는 남기고 푸시만 다시 시도할 수 있게 한다.
  - annotated tag의 서명이 켜져 있는데 서명에 실패하면 Git 오류를 보인다. 서명 없이 다시 만들지 않는다.

### FR-8: 그래프 위의 worktree

- Input: `git worktree list --porcelain -z`, Orca 작업 공간 목록
- Output: worktree 이름표, 작업 공간 이동
- Business rules:
  - 각 worktree가 있는 커밋에 이름표를 붙이고 브랜치 이름을 함께 보인다. detached면 폴더 이름을 보인다. 현재 worktree는 강조한다.
  - 이름표를 누르면 경로와 `Open workspace` 버튼이 있는 작은 창을 보인다. 버튼을 누르면 그 폴더가 아직 이 레포의 worktree인지 확인하고, 경로와 호스트가 같은 Orca 작업 공간을 찾아 `workspace.open`으로 이동한다.
  - worktree 생성과 삭제는 제공하지 않는다. Orca 기능을 쓴다.
- Edge cases:
  - Orca에 등록되지 않은 worktree는 이름표만 보이고, 누르면 경로를 알려준다. 심볼릭 링크 경로로 등록했거나 손으로 옮긴 worktree는 찾지 못할 수 있다.
  - 폴더가 사라진 worktree(prunable)는 흐리게 표시하고 이동을 막는다.

### FR-9: 레포 설정

패널 안의 설정 화면에서 이 레포의 설정(`git config --local`)을 보고 고친다. 전역 설정은 고치지 않는다. remote는 `git remote`로, upstream은 `git branch`로 바꾼다. 원격 브랜치와 연결을 Git이 함께 옮기기 때문이다.

- Input: 설정 값, remote 정보
- Output: 현재 값과 출처, 저장 결과
- 항목:

  | 묶음 | 항목 |
  |---|---|
  | 사용자 | `user.name`, `user.email` |
  | remote | 추가, 이름 변경, URL 변경, 삭제 (`origin` 포함 전체) |
  | 서명 | `commit.gpgsign`, `user.signingkey`, `gpg.format` |
  | 브랜치 연결 | 로컬 브랜치별 upstream 지정·해제 |
  | 파일 | `.git/config`를 Orca 에디터로 열기 |

- Business rules:
  - **저장:** 글자는 `Save`나 Enter로만 저장하고, 스위치와 목록은 고르면 바로 저장한다. 저장하지 않은 글자는 화면을 닫아도 남는다.
  - 사용자가 본 뒤로 다른 곳에서 바뀐 값은 덮어쓰지 않는다. 새 값을 보이고 다시 저장하게 한다. 가려진 비밀번호만 바뀐 것은 알 수 없다.
  - 레포 값이 없으면 전역 등에서 물려받은 값을 흐리게 보이고 출처를 표시한다(`git config --show-scope`). 레포 값을 지우면 물려받은 값으로 돌아간다.
  - 같은 레포의 worktree는 설정을 함께 쓴다는 점을 화면에 알린다.
  - remote 삭제는 그 remote의 원격 브랜치 목록도 로컬에서 사라진다는 것과 upstream을 잃는 브랜치 수를 알리고 확인받는다. 레포에 설정된 refspec 밖이라 Git이 지우지 않은 원격 브랜치가 있으면 알린다.
  - remote를 추가하거나 바꿀 때 서버에 접속하지 않는다. `ext::` 같은 전송 방식을 막지 않으며, 실행 여부는 Git 설정을 따른다.
  - 값에 사용자 정보가 든 remote URL은 가려서 보인다. 고칠 때는 URL 전체를 새로 입력한다.
  - **`.git/config` 열기:** Orca는 작업 공간 폴더 안의 파일만 연다. 메인 worktree에서는 바로 연다. 추가 worktree에서는 메인 worktree의 작업 공간으로 이동해 연다. 메인 작업 공간이 Orca에 없거나, submodule이나 bare 레포라서 작업 공간 밖에 있거나, Orca가 거절하면 파일 경로를 보인다.
- Edge cases:
  - 푸시 주소(`pushurl`)가 따로 있으면 있다는 것만 읽기 전용으로 보이고 건드리지 않는다.
  - URL이 여러 개인 remote는 이름만 바꿀 수 있다. URL이 없는 remote는 목록에 나오지 않는다.
  - `team`이라는 remote가 있으면 `team/x`를 만들 수 없고, 반대도 같다. Git이 두 remote의 브랜치를 섞는다.
  - Git이 여러 단계 중간에 멈추면 어디까지 됐는지 알리고 되돌리지 않는다.
  - worktree별 설정(`extensions.worktreeConfig`)이나 `include`, 환경 변수에서 온 값은 출처만 표시하고 고치지 않는다.
  - 에디터에서 설정 파일을 직접 고쳐도 설정 화면을 다시 열면 새 값이 보인다.

### FR-10: merge, rebase, cherry-pick, revert

그래프와 목록에서 고른 대상을 현재 브랜치에 적용한다.

- Input: 브랜치, 원격 브랜치, tag 또는 커밋, 동작별 선택 사항
- Output: 바뀐 현재 브랜치, 충돌로 멈춘 상태(FR-11), 실패 원인
- Business rules:
  - 네 동작 모두 현재 worktree의 현재 브랜치에만 한다. 다른 브랜치를 바꾸려면 먼저 전환한다. 실행 전에 무엇이 어디에 적용되는지 브랜치 이름과 커밋 수로 보이고 확인받는다.
  - **merge:** 고른 대상을 현재 브랜치에 합친다. fast-forward가 되면 그렇게 하는 것이 기본이고, 항상 merge 커밋을 만드는 `--no-ff`를 고를 수 있다. 메시지는 Git 기본값을 쓴다. `--squash`는 제공하지 않는다. merge로 기록되지 않는 별도 커밋을 만들어야 끝난다.
  - **rebase:** 현재 브랜치에만 있는 커밋을 고른 대상 위로 옮긴다. 옮길 커밋에 이미 원격에 있는 것이 있으면 강제 푸시가 필요해진다고 알리고, merge 커밋이 있으면 펴진다고 알린다. 이미 원격에 있는지는 현재 브랜치에 연결된 원격 브랜치를 기준으로 판단한다. 연결된 원격 브랜치가 없으면 원격에 있다고 표시하지 않는다. 다른 브랜치는 함께 옮기지 않는다.
  - **cherry-pick:** 고른 커밋 하나를 현재 브랜치에 복사한다.
  - **revert:** 고른 커밋 하나를 되돌리는 새 커밋을 만든다. 메시지는 Git 기본값을 쓴다.
  - merge 커밋을 cherry-pick하거나 revert할 때는 기준이 될 부모를 고르게 한다(`-m`). 대상, 현재 브랜치, 고른 쪽을 한 창에 보이고 그 창의 실행 버튼으로 확인받는다. 부모가 셋 이상이면 앞의 둘 중에서만 고르고, 나머지 부모의 변경도 함께 들어간다고 알린다.
  - **시작 조건:** 추적 중인 파일에 커밋하지 않은 변경이 있으면 시작하지 않고, stash(FR-12)를 제안한다. 그래야 중단했을 때 원래 상태로 돌아간다. Git은 rebase가 아니면 겹치지 않는 변경을 허용하기도 하지만, 네 동작에 똑같이 적용한다.
  - **무시된 파일:** 대상이 새로 추가하는 경로에 `.gitignore`로 무시된 파일이 있으면 시작 전에 멈추고 그 파일을 보인다. Git은 네 동작 모두에서 이런 파일을 말없이 덮어쓴다. `git merge --no-overwrite-ignore`도 fast-forward가 아니면 막지 못한다.
  - 사용자 설정(`merge.ff`, `branch.<name>.mergeOptions`, `rebase.autoStash`, `rebase.updateRefs`, `rebase.rebaseMerges`, `revert.reference` 등)과 상관없이 화면에서 고른 대로 실행한다. rebase 설정은 `-c rebase.updateRefs=false`처럼 `-c`로 덮는다. `--no-update-refs` 같은 옵션은 최소 버전인 Git 2.36에 없어 실패한다.
  - 편집기를 띄우지 않는다(`GIT_EDITOR=true`). hook과 서명 설정은 그대로 따르고, 실패하면 출력을 보인다.
- Edge cases:
  - detached HEAD에서는 rebase를 막는다. 나머지는 결과 커밋이 어느 브랜치에도 속하지 않는다고 알린다.
  - 이미 합쳐진 대상, 옮길 커밋이 없는 rebase는 할 일이 없다고 알린다.
  - cherry-pick의 결과가 비면 Git이 멈춘다. 이미 적용된 변경이라고 알리고 건너뛰기나 중단을 고르게 한다. revert의 결과가 처음부터 비면 Git은 진행 상태를 남기지 않고 끝나므로 할 일이 없다고 알린다. 충돌을 해결한 결과가 현재 브랜치와 같아져 비면, 둘 다 커밋할 것이 없다고 알리고 건너뛰기나 중단을 고르게 한다.
  - 공통 조상이 없는 브랜치의 merge는 거절하고 Git 오류를 보인다.
  - `user.name`이나 `user.email`이 없으면 설정 화면(FR-9)으로 안내한다.
  - submodule 폴더가 지워지는 경우와 Git이 중간에 멈춘 경우는 FR-6과 같다.

### FR-11: 진행 중인 작업과 충돌 처리

FR-10이 충돌로 멈추면 상태를 보이고 끝낼 방법을 준다. 충돌 난 내용은 패널이 아니라 Orca 에디터에서 고친다.

- Input: 현재 worktree의 Git 상태
- Output: 진행 중인 작업 이름, 대상, 충돌 파일 목록, 계속·건너뛰기·중단
- Business rules:
  - 상태는 매번 Git에서 읽고 워커 메모리에 두지 않는다. 충돌 파일은 `git status --porcelain=v2 -z`로, 진행 중인 작업은 worktree의 Git 폴더(`git rev-parse --git-dir`)에 있는 다음 파일로 안다. 추가 worktree에는 이 폴더가 따로 있다. 자동 확인마다 읽으므로 그 폴더에서 `git grep --no-index` 한 번으로 모두 읽는다. 빈 파일은 이 방법으로 보이지 않는다. 터미널이나 에이전트가 시작한 작업도 똑같이 보인다.
    - merge: `MERGE_HEAD`
    - rebase: `rebase-merge/`의 파일 또는 `rebase-apply/head-name`. `head-name` 없이 `rebase-apply/`만 있으면 `git am`이다. rebase 도중 merge나 cherry-pick에서 멈추면 그 파일도 함께 있으므로 rebase를 먼저 본다.
    - cherry-pick, revert: `CHERRY_PICK_HEAD`, `REVERT_HEAD` 또는 `sequencer/`. 여러 커밋을 옮기다가 충돌을 직접 커밋하면 앞의 두 파일은 사라지고 `sequencer/`만 남는다. 이때 둘 중 무엇인지는 `sequencer/todo`로 안다.
    - 위의 어느 것도 없는데 충돌 파일이 있으면 "해결되지 않은 충돌"이다. stash를 적용하다 충돌했을 때 이렇게 된다. 해결됨 표시만 주고 계속·건너뛰기·중단은 없다.
  - 진행 중이면 어느 탭에서든 작업 이름, 대상, 남은 충돌 파일 수를 보인다. rebase는 몇 번째 커밋인지도 보인다.
  - 충돌 파일에는 종류(양쪽 수정, 한쪽 삭제, 양쪽 추가 등)를 보인다. 고친 파일은 해결됨으로 표시하고(`git add` 또는 `git rm`), 다른 곳에서 표시한 것도 자동 확인으로 반영한다.
  - **고치기:** 충돌 파일을 누르면 Orca 에디터로 연다(`editor.open`). 터미널이나 에이전트로 고쳐도 된다. 패널은 파일 내용을 보이지 않는다. 원격 호스트 등에서 열리지 않으면 파일 경로를 보인다.
  - **다른 파일 보기:** 그래프의 진행 중 행을 누르면 충돌 파일과 함께 이미 합쳐진 파일도 보인다(FR-14). 그 행의 숫자는 바뀐 파일 전체의 수다.
  - **한쪽 고르기:** 파일마다 한쪽 버전을 통째로 고를 수 있다. 한쪽이 지운 파일은 남기기와 지우기를 고른다. 에디터로 고칠 수 없는 바이너리도 이렇게 처리한다. 그 파일에서 고친 내용과 다른 쪽의 변경이 사라진다고 알리고 확인받은 뒤 해결됨으로 표시한다.
  - 양쪽은 "ours"와 "theirs"가 아니라 브랜치 이름이나 커밋으로 부른다. rebase에서는 Git의 두 말이 반대가 되기 때문이다.
  - **계속:** 충돌 파일이 모두 해결됨일 때만 켠다. 파일에 충돌 표시(`<<<<<<<`)가 남아 있으면 파일을 보이고 다시 확인받는다. Git은 표시가 남아 있어도 그대로 커밋한다. rebase는 다음 커밋에서 다시 충돌할 수 있다.
  - **해결한 뒤 고친 파일:** 해결됨으로 표시한 뒤 다시 고친 파일이 있으면 계속하기 전에 그 파일을 보이고, 고친 내용까지 스테이지해서 계속할지 확인받는다.
  - **건너뛰기:** rebase, cherry-pick, revert에만 있다. 지금 커밋의 변경이 빠진다고 알리고 확인받는다.
  - **중단:** 해결한 내용이 사라진다고 알리고 확인받은 뒤 `--abort`로 시작 전으로 돌아간다.
  - 진행 중이거나 해결되지 않은 충돌이 있으면 전환, 현재 브랜치 최신화, FR-10의 새 작업, stash 저장과 적용, stash로 브랜치 만들기, stage·커밋·discard(FR-14)를 막는다. stash 삭제와 체크아웃이 필요 없는 푸시, tag, 다른 브랜치 작업은 그대로 된다.
- Edge cases:
  - 커밋하지 않은 변경이 있는 채로 터미널에서 시작한 merge는 중단해도 그 변경이 온전히 돌아오지 않을 수 있다고 알린다.
  - `git am`, bisect는 이름만 보이고 터미널에서 끝내라고 안내한다.
  - 확인 창을 보는 사이에 상태가 바뀌었으면 실행하지 않고 새 상태를 보인다.
  - 시간 초과나 끊긴 연결로 끝을 보지 못하면 `unsettled`로 알리고 상태를 다시 읽는다.

### FR-12: stash

커밋하지 않은 변경을 잠시 넣어 두고 다시 꺼낸다. 목록은 그래프, 브랜치, tag 다음의 네 번째 탭에 둔다.

- Input: 메시지(선택), 추적하지 않는 파일 포함 여부, stash 항목
- Output: stash 목록(메시지, 브랜치, 시간, 바뀐 파일), 실패 원인
- Business rules:
  - **저장:** `git stash push`. 추적하지 않는 파일은 기본으로 넣지 않고 고를 수 있다(`--include-untracked`). 무시된 파일은 넣지 않는다. 파일을 골라 저장하는 기능은 없다. FR-14의 체크박스도 stash에는 쓰이지 않는다.
  - **적용:** 적용만 하기(apply)와 적용한 뒤 지우기(pop)를 고른다. 고르면 확인 창 없이 바로 적용한다.
  - **삭제:** 바뀐 파일을 보이고 항상 확인받는다. 모두 지우기는 없다.
  - **브랜치 만들기:** stash를 저장했던 커밋에서 새 브랜치를 만들어 전환하고 적용한다(`git stash branch`). 실행 전에 적용에 성공한 stash가 지워진다고 알린다.
  - 자동 stash는 없다. FR-6이나 FR-10이 변경 때문에 멈췄을 때 저장을 제안할 뿐이고, 작업이 끝나도 자동으로 꺼내지 않는다.
  - `stash@{n}`의 번호는 다른 곳에서 저장하거나 지우면 바뀐다. 사용자가 본 커밋 해시와 번호가 여전히 맞는지 실행 직전에 확인하고, 다르면 멈추고 목록을 다시 읽는다.
  - 같은 레포의 worktree는 stash를 함께 쓴다는 점을 화면에 알린다.
- Edge cases:
  - 적용하다 충돌하면 FR-11처럼 충돌 파일과 해결됨 표시를 보인다. Git에 이 상태의 계속이나 중단이 없으므로 버튼도 없다. 충돌 파일을 모두 해결됨으로 표시하면 끝난다. pop이어도 stash는 남는다고 알린다.
  - 지금 있는 변경과 겹치면 Git이 거절한다. 아무것도 바꾸지 않고 파일을 보인다.
  - 저장할 변경이 없으면 할 일이 없다고 알린다.

### FR-13: interactive rebase

현재 브랜치의 커밋을 정리한다. FR-10~FR-12를 마친 뒤 별도 작업으로 진행하며, 세부 동작은 그때 정한다.

- Input: 시작 커밋, 커밋별 동작과 순서
- Output: 정리된 현재 브랜치, 충돌로 멈춘 상태(FR-11)
- Business rules:
  - 커밋 순서 변경, squash, fixup, drop, 메시지 수정(reword)을 다룬다.
  - 시작 조건, 무시된 파일, 이미 푸시한 커밋 안내는 FR-10의 rebase와 같고, 충돌 처리는 FR-11을 쓴다.

### FR-14: 커밋하지 않은 변경 (파일 목록, stage, 커밋, discard)

바뀐 파일을 보고, 골라서 커밋하거나 버린다. 파일 내용은 패널이 아니라 Orca 에디터에서 본다.

- Input: 파일 선택, 커밋 메시지
- Output: Staged·Unstaged·Untracked 파일 목록, 새 커밋, 실패 원인
- Business rules:
  - **여는 곳:** 그래프 맨 위의 "Uncommitted changes (N)" 행을 누르면 그래프 자리를 덮는 화면이 열리고, 뒤로 버튼으로 돌아간다. 탭은 늘리지 않는다.
  - **목록:** Staged, Unstaged, Untracked로 나눈다. 일부만 stage된 파일은 두 곳에 나오고 전체 개수에는 한 번만 센다. 추적하지 않는 폴더는 파일 하나하나로 보인다. 섹션마다 500개까지 보이고 나머지는 개수로 알린다.
  - **이름 변경:** stage된 파일 가운데 내용이 똑같은 것만 이름 변경으로 보이고 1로 센다. 내용도 바뀌었으면 지워진 파일과 새 파일로 보인다. 비슷한 정도를 재려면 파일 내용이 필요한데 partial clone에는 없을 수 있다.
  - **파일 열기:** 파일을 누르면 Orca 에디터로 연다. 열리지 않으면 경로를 보인다. 메뉴에서 경로를 복사할 수 있다.
  - **stage, unstage:** 체크박스는 stage하거나 unstage할 파일을 고르는 데만 쓴다. 섹션 전체를 고르면 화면에 다 보이지 않은 파일도 들어간다. 되돌릴 수 있으므로 확인받지 않고, 그사이 목록에서 사라진 파일은 건너뛴다. Git이 고른 파일을 stage하지 못하면 하나도 옮기지 않는다. 지워진 파일은 나머지를 stage한 다음 따로 넣는다. 대소문자를 구분하지 않는 디스크에서는 새 파일의 폴더 이름을 `git add`처럼 이미 추적 중인 표기에 맞춘다.
  - **커밋:** 체크와 상관없이 stage된 것 전체를 커밋한다. 화면에 보인 stage 상태, HEAD, 현재 브랜치가 그대로일 때만 실행하고, 다르면 무엇이 바뀌었는지 알리고 새로 읽는다. 메시지는 Git의 `whitespace` 규칙으로 정리한다. 앞뒤 빈 줄과 줄 끝 공백을 없애고, 이어진 빈 줄 여러 개는 하나로 줄인다. `#`으로 시작하는 줄은 남는다. hook과 서명은 사용자 설정을 따른다. amend, 푸시까지 한 번에 하기, 메시지 템플릿은 없다.
  - 쓰던 메시지는 worktree마다 패널이 열려 있는 동안만 남긴다.
  - **discard:** 항상 확인받는다. Unstaged 파일은 stage된 내용으로 되돌리고(stage한 것이 없으면 마지막 커밋과 같다), Untracked 파일은 지운다. 무시된 파일은 지우지 않는다. Staged에는 discard가 없다. 먼저 unstage한다.
  - **discard 확인:** 확인 창을 열 때 대상 파일의 상태와 내용을 해시로 기억하고, 실행 직전에 다시 계산해 하나라도 다르면 아무것도 버리지 않고 다시 확인받는다. 지워진 파일의 자리는 그다음, 첫 명령 바로 앞에서 확인한다.
  - **discard 순서:** 파일을 먼저 되돌리고 새 파일을 나중에 지운다. 새 파일이 되돌릴 파일의 자리에 있거나 `.gitignore`를 되돌릴 때만 새 파일을 먼저 지운다. 어느 쪽이든 앞의 절반이 끝나면 나머지 대상 파일을 다시 확인하고, 그사이 바뀌었으면 그대로 둔다.
  - **작업 진행 중:** FR-11의 작업이나 해결되지 않은 충돌이 있으면 읽기 전용으로 보인다. 파일은 열 수 있다. 워커도 stage, unstage, 커밋, discard를 거절한다.
- Edge cases:
  - 커밋을 hook이 막거나 서명에 실패하면 커밋하지 않았다고 알리고, Git 출력을 보이고, 메시지와 stage 상태를 그대로 둔다. hook은 사용자의 문자 인코딩(`LC_CTYPE`)으로 실행한다. 사용자가 `LC_ALL`로만 정했으면 전해지지 않는다. hook이 커밋 내용을 바꿨으면 성공과 함께 알린다. 이름이나 이메일이 없으면 설정 화면(FR-9)으로 안내한다. 결과를 보지 못하면 모른다고 알린다.
  - 지워진 파일의 자리에 다른 파일이나 폴더가 생겼으면 discard하지 않고 그 파일을 보인다. Git은 자리에 있는 것을 말없이 지운다. 무시된 파일과 아직 커밋이 없는 다른 Git 레포도 마찬가지다. 그 파일을 함께 버리겠다고 골랐을 때만 진행한다.
  - 파일이 폴더로, 또는 폴더가 파일로 바뀐 자리에서 일부만 고르면 stage나 unstage를 하지 않고 함께 골라야 할 파일을 알린다. Git은 둘을 함께 바꾼다.
  - 지울 새 파일의 이름이 추적 중인 파일과 대소문자나 악센트 표기만 다르면 discard하지 않고 두 이름을 보인다. 디스크에 따라 같은 파일일 수 있다.
  - stage한 파일이 디스크에서 지워졌으면 unstage하지 않고 알린다. stage된 내용이 유일한 사본이다. stage한 새 파일이면 그 삭제도 stage하지 않는다. 나머지 파일은 옮긴다.
  - discard가 도중에 실패하면 지운 파일, 되돌린 파일, 없어진 파일, 남은 파일을 나눠 알린다.
  - `git add --intent-to-add`로 넣은 파일은 Untracked에 보인다. discard하면 지운다. 디스크에서 이미 지워졌으면 discard는 없고, stage하면 목록에서 빠진다.
  - submodule은 다른 커밋을 가리킬 때만 stage할 수 있다. 안의 파일만 바뀐 submodule과 다른 Git 레포인 폴더는 보이기만 한다. 셋 다 discard는 없다.
- 한계: 마지막 확인과 첫 Git 명령 사이의 아주 짧은 틈에 바뀐 내용은 Git으로 막을 수 없다.

## 이후 후보

2026-12-29에 Git 문서와 다른 Git 도구(Git Graph, lazygit)를 조사했다. 아래는 이번 범위에 넣지 않은 기능이다. 넣기로 하면 먼저 FR로 옮긴다.

| 기능 | 하는 일 | 참고할 점 |
|---|---|---|
| reset | 현재 브랜치를 고른 커밋으로 옮긴다(soft, mixed, hard) | hard는 커밋하지 않은 변경을 지운다 |
| reflog | 지운 브랜치나 reset 전 커밋을 찾아 되살린다 | rebase를 되돌리는 방법이 되기도 한다 |
| merge 충돌 미리 보기 | `git merge-tree --write-tree`로 작업 파일을 건드리지 않고 충돌 여부를 안다 | 최소 버전보다 새로운 Git 2.38이 필요하다 |
| 체크아웃 없는 merge | `merge-tree`, `commit-tree`, `update-ref`를 이어 merge 커밋을 만든다 | 여러 명령으로 흉내 내지 않는다는 원칙 2와 부딪힌다 |
| 체크아웃 없는 rebase | `git replay` | Git에서 아직 실험 기능이다 |
| 커밋 하나만 고치기 | `git history`의 reword, fixup, split, drop, squash | Git 2.54부터 있는 실험 기능이다. 충돌이 나거나 다시 쓸 범위에 merge 커밋이 있으면 거부한다 |
| rebase 확장 | 일부 커밋만 옮기기(`--onto`), 쌓인 브랜치 함께 옮기기(`--update-refs`) | `--update-refs`는 Git 2.38이 필요하다 |
| 여러 커밋 cherry-pick | 고른 커밋들을 한 번에 복사한다 | 그래프에 여러 개를 고르는 기능이 먼저 필요하다 |
| 브랜치·커밋 비교 | 한쪽에만 있는 커밋과 바뀐 파일을 보인다 | 파일 내용은 보이지 않는다 |
| range-diff | rebase나 강제 푸시 전후의 커밋 묶음을 비교한다 | 출력이 diff라서 범위를 다시 정해야 한다 |
| bisect | good, bad를 표시하며 버그가 생긴 커밋을 찾는다 | 진행 중 상태 화면은 FR-11과 함께 쓸 수 있다 |
| 파일 히스토리, blame | 파일이나 줄 단위로 변경 이력을 본다 | 파일 내용을 보이는 화면이 필요하다 |
| 그 밖 | patch 내보내기·적용, archive, submodule 업데이트, sparse-checkout, rerere, notes | 수요가 적을 것으로 본다 |

## Quality Attributes

- Performance: 커밋 1만 개 레포에서 첫 화면이 로컬 1초, 연결이 열린 SSH 3초 안에 보인다. 레인 배치는 커밋 1만 개에 100ms 이하다. 변화가 없는 자동 확인은 화면을 다시 그리지 않는다.
- Scalability: 단일 사용자용이다. 커밋 10만 개 이상인 레포에서도 필요한 만큼만 불러와 멈추지 않아야 한다.
- Availability: 네트워크가 끊겨도 로컬 레포의 그래프와 로컬 작업은 된다.
- Observability: 실패한 Git·SSH 명령의 하위 명령, 종료 코드, 걸린 시간, 가린 오류 출력을 로그에 남긴다. 성공한 자동 확인은 남기지 않는다.
- Security:
  - 셸 문자열로 명령을 만들지 않는다. SSH 원격 명령만 예외이고 모든 인자를 quoting한다.
  - 패널은 임의의 Git 명령을 요청할 수 없다. 워커는 `protocol.ts`에 선언된 작업만 받고 입력을 검사한다.
  - 자격 증명을 읽거나 저장하지 않는다. 외부 전송은 사용자의 Git remote와 SSH 서버로만 한다.
  - 커밋 메시지, 작성자, ref 이름은 믿을 수 없는 글로 다루고 HTML로 넣지 않는다.
- Testability:
  - 워커(Vitest): 임시 폴더에 실제 Git 레포와 bare remote를 만들어 FR-4~FR-14를 검증한다. 충돌은 실제로 일으켜 계속, 건너뛰기, 중단 뒤의 히스토리와 작업 파일을 확인한다. 체크아웃하지 않은 브랜치·tag 푸시에서 HEAD와 작업 파일이 그대로인지, lease 보호가 동작하는지, discard가 확인받지 않은 파일을 남겨 두는지 반드시 확인한다. 사용자의 전역 Git 설정에는 영향받지 않게 한다.
  - SSH(Vitest): 인자를 받아 로컬 셸에서 실행하는 가짜 `ssh`로 quoting과 연결 실패를 검증한다. 공백, 따옴표, `$`가 든 경로와 이름을 넣는다.
  - 그래프 배치(Vitest): 병합, 여러 뿌리, 이어 불러오기에서 순수 함수를 검증한다.
  - E2E(Playwright): `devHost`로 띄운 패널에서 주요 흐름과 확인 창을 검증한다.
  - 실제 Orca: 로컬 레포, SSH 호스트 하나, 페어링된 서버 하나에서 직접 확인한다. `orca plugin shot`으로 라이트·다크를 본다.
  - 커버리지 수치 목표는 두지 않는다.

## Constraints

- `execution: "trusted-worker"`가 필요하다. Orca host API에는 Git이나 임의 명령을 실행하는 기능이 없다. 설치할 때 사용자가 승인해야 한다.
- capability는 `workspace:read`, `workspace:write`, `settings:own`만 쓴다. 늘리려면 이 문서부터 바꾼다.
- 패널과 워커를 실행하는 환경은 macOS와 최신 Orca 데스크톱이다. SSH 서버는 macOS와 Linux만 지원한다. Windows와 WSL 대응 코드는 넣지 않는다.
- SSH는 키 인증만 지원한다.
- Orca 설치 한도(파일 2,000개, 전체 50 MiB) 안에 있어야 한다.
- 설치할 때 빌드가 없으므로 `dist/`를 항상 최신으로 커밋한다.
- 브랜치 전략은 DiagramPad와 같다. 기능 브랜치는 `develop`으로 모으고 `main`에서 배포한다.
- `main`과 `develop`은 PR로만 바꾸고, `Check`와 `Test`를 통과해야 머지한다. 머지는 merge commit만 쓴다(squash, rebase 금지). 직접 푸시, PR 생성, tag 생성은 `byron1st`만 할 수 있다.
- 만들지 않는 것: diff, 파일 일부만 stage하기, amend, PR/MR, CI, 웹 링크, 레포 선택 목록, worktree 생성·삭제, tag 변경, 원격 브랜치 이름 변경, 전역 Git 설정 수정, 자동 fetch

## Dependencies

- Orca plugin platform: manifest format 2, `workspace.readContext`, `workspace.list`, `workspace.open`, `editor.open`, `settings.get/set`, `settings.onDidChange`, `workspace.changed`, `plugin.request`, 패널 CSS 변수
- `orca` CLI: `host list`, `environment list`, `worktree list --environment`(실행 중), `plugin validate|dev|shot|logs`(개발)
- 시스템 프로그램: `git`(이 Mac과 각 SSH 서버), `ssh`
- 런타임 라이브러리: `react`, `react-dom`만 쓴다
- 개발: `vite`, `@vitejs/plugin-react`, `typescript`, `vitest`, `@vitest/coverage-v8`, `@testing-library/react`(`dom`, `user-event` 포함), `jsdom`, `@playwright/test`, `eslint`, `typescript-eslint`, `eslint-plugin-react-hooks`, `globals`, `prettier`(포맷 검사). 버전은 DiagramPad와 맞춘다
- 참고 구현: DiagramPad(레포 구조, 빌드, CI, `AGENTS.md`), git-control 0.27.1(SSH 실행과 호스트 찾기 방식). git-control은 manifest에 MIT라고 적혀 있지만 라이선스 파일이 없으므로 코드를 복사하지 않고 방식만 참고한다

## Open Questions

### 정해야 할 것

- **interactive rebase의 실행 방식(FR-13):** Git은 할 일 목록과 새 메시지를 편집기 명령으로 받는다. 셸 문자열을 만들지 않고 원격 서버에 아무것도 설치하지 않으면서 넘길 방법을 그 작업에서 정한다.

### 실제 Orca에서 확인할 것

아래는 클라우드에서 개발해 아직 실제 Orca로 확인하지 못했다. 코드에는 안 될 때의 대체 동작이 들어 있다.

- **원격 레포의 파일 열기(FR-11, FR-14):** `editor.open`이 SSH 호스트와 페어링된 서버의 파일을 여는지 확인한다. 안 되면 경로만 보인다.
- **원격 레포의 `.git/config` 열기:** `editor.open`이 SSH 호스트와 페어링된 서버의 `.git/config`를 여는지, 상대 경로를 받는지 확인한다. 안 되면 경로만 보인다.
- **페어링된 서버의 작업 공간으로 이동:** `workspace.open`이 페어링된 서버의 작업 공간으로 이동하는지 확인한다. 안 되면 오류를 보인다.
- **해시 복사:** 사이드바 패널에서 `navigator.clipboard`를 쓸 수 있는지 확인한다. DiagramPad의 custom editor frame에서는 거부된다. 안 되면 커밋을 열어 해시를 선택하라고 안내한다.
- **워커의 SSH 에이전트:** 앱에서 켠 워커의 환경 변수에 `SSH_AUTH_SOCK`이 있는지 확인한다.

## Decision Log

- 2026-12-28: 자주 쓰는 기능만 담은 가벼운 도구로 만든다. git-control은 기능이 너무 많고, 체크아웃 없는 branch·tag 푸시가 필요했다.
- 2026-12-28: GitHub·GitLab은 Git remote로만 지원한다. 웹 링크와 API 연동은 기각했다.
- 2026-12-28: 패널은 포커스된 작업 공간을 따라간다. 고정과 레포 선택 목록은 기각했다.
- 2026-12-28: 원격 레포의 Git은 그 서버에서 서버의 로그인으로 실행한다. SSH 호스트와 페어링된 Orca 서버를 모두 지원한다.
- 2026-12-28: fetch, 체크아웃 없는 최신화, 체크아웃을 모두 넣는다. 체크아웃은 가장 기본 기능이다.
- 2026-12-28: 현재 브랜치도 fast-forward로만 당겨올 수 있게 한다. 갈라진 기록의 머지·리베이스는 범위 밖이다.
- 2026-12-28: worktree는 표시와 이동만 한다. 생성·삭제는 Orca와 겹쳐 기각했다.
- 2026-12-28: tag 변경은 제공하지 않는다. Git이 지원하는 생성과 삭제로 충분하다.
- 2026-12-28: 강제 푸시는 일반 푸시가 거부됐을 때만 확인을 거쳐 `--force-with-lease`로 한다. 조건 없는 `--force`는 기각했다.
- 2026-12-28: 설정은 사용자, remote, 서명, upstream만 편집하고 `.git/config`를 여는 링크를 둔다. 모든 키를 편집하는 표는 기각했다.
- 2026-12-28: 커밋 상세는 바뀐 파일 목록까지 보인다. diff는 기각했다.
- 2026-12-28: 로컬 상태만 자동 확인하고 fetch는 새로고침을 누를 때만 한다.
- 2026-12-28: 이름은 MinimalGit, id는 `minimal-git`이다.
- 2026-12-28: 초안의 가정(커밋 300개 단위 불러오기, 자동 확인 간격, Git 2.36 이상, 삭제 순서, 성능 목표 등)을 확정한다.
- 2026-12-28: `main`·`develop` 보호 규칙과 merge commit 전용 정책을 정한다.
- 2026-12-28: 워커는 예상한 실패를 던지지 않고 `{ ok: false, error }` 응답으로 돌려준다. Orca가 플러그인 고유 오류 코드를 전달하지 않는다.
- 2026-12-28: 다른 레포의 코드를 복사해 두지 않는다. 설치 용량 검사는 필요 없어 제거한다.
- 2026-12-28: 구현하며 달라진 내용은 단계마다 고치지 않고 마지막에 한 번에 이 문서에 반영한다.
- 2026-12-28: 결과를 보지 못한 쓰기는 실패로 알리지 않고 "모른다"고 알린다. SSH 연결이 끊겨도 서버의 Git은 계속 돌 수 있다.
- 2026-12-28: 체크아웃 없는 최신화는 추적 ref로 받은 뒤 `git update-ref`로 옮긴다. `git fetch`로 로컬 브랜치에 바로 받는 방식은 받는 동안의 전환을 막지 못해 기각했다.
- 2026-12-28: 강제 푸시 확인은 fetch 대신 푸시 주소를 직접 읽는다. fetch 주소와 푸시 주소가 다를 수 있다.
- 2026-12-28: 전환하거나 현재 브랜치를 최신화할 때 무시된 파일도 덮어쓰지 않는다(`--no-overwrite-ignore`). Git은 원래 말없이 덮어쓴다.
- 2026-12-28: 설정의 글자는 자동 저장하지 않는다. 반만 쓴 이메일이 바로 적용되기 때문이다.
- 2026-12-29: merge, rebase, cherry-pick, revert, stash를 범위에 넣고 한 번에 구현한다. interactive rebase도 넣되 별도 작업으로 한다. 2026-12-28에 이 기능들을 범위 밖으로 둔 결정을 바꾼다.
- 2026-12-29: merge와 rebase는 충돌 처리와 함께 제공한다. 충돌 난 내용은 Orca 에디터에서 고치고, 패널은 상태, 파일별 한쪽 고르기, 계속·건너뛰기·중단을 맡는다. 패널 안에서 고치는 방식은 diff와 편집 화면이 필요해서, 충돌하면 바로 되돌리는 방식은 터미널에서 다시 해야 해서 기각했다.
- 2026-12-29: 조사했지만 이번에 넣지 않은 고급 기능은 "이후 후보"에 남긴다.
- 2026-12-29: 패널이 작업 공간의 id를 받지 못하면 워커에 묻는다(`workspace.focused`). Orca는 페어링된 서버 작업 공간의 id를 워커에만 준다.
- 2026-12-29: 실제 페어링된 서버에서 `orca environment list`, `orca worktree list --environment`, `orca host list`의 JSON 모양이 예상과 같고, 워커가 그 목록의 id로 레포를 열어 브랜치와 커밋 그래프를 읽는 것을 확인했다. 이때 `workspace.readContext`의 답은 목록에서 고른 id로 대신 넣었다.
- 2026-12-29: 실제 Orca에서 페어링된 서버 작업 공간의 그래프가 보이는 것을 확인했다. `workspace.list`에는 그 작업 공간이 없으므로, 워커가 `workspace.readContext`의 id를 `orca worktree list --environment`에서 찾았고 앱에서 켠 워커가 `orca` CLI도 찾았다는 뜻이다.
- 2026-12-29: 접속에 실패한 작업 공간은 이벤트가 와도 자동 확인과 같은 간격을 두고 다시 접속한다. 실패한 로그인이 몰리면 서버가 로그인을 차단할 수 있다. 이벤트 없이 스스로 다시 접속하는 방식은 로그인 실패를 늘리므로 기각했다.
- 2026-12-29: 진행 중인 작업이나 해결되지 않은 충돌이 있으면 stash로 브랜치 만들기도 막는다. stash 삭제는 허용한다.
- 2026-12-29: stash로 브랜치를 만들면 적용에 성공한 stash가 지워진다고 실행 전에 알린다.
- 2026-12-29: rebase로 옮길 커밋이 이미 원격에 있는지는 현재 브랜치에 연결된 원격 브랜치를 기준으로 판단한다.
- 2026-12-29: 결과가 빈 revert는 할 일이 없다고 알린다. cherry-pick처럼 Git이 멈춘다고 적었던 것을 바꾼다. Git 2.36과 2.43에서 재 보니 빈 revert는 `REVERT_HEAD`를 남기지 않아 건너뛰거나 중단할 것이 없다.
- 2026-12-29: 해결됨으로 표시한 뒤 고친 파일이 있으면 계속하기 전에 알리고 함께 넣을지 확인받는다. Git은 스테이지한 내용만 커밋하므로, 그대로 계속하면 고친 내용이 말없이 빠지거나 충돌 표시가 든 옛 내용이 커밋된다.
- 2026-12-29: 진행 중인 작업의 상태 파일은 `git rev-parse --git-path`로 하나씩 찾지 않고 worktree의 Git 폴더에서 한 번에 읽는다. 파일마다 찾고 읽으면 자동 확인 한 번에 Git 명령이 15개 넘게 필요했다.
- 2026-12-29: stash 목록은 네 번째 탭에 둔다. 디자인에서 정했다.
- 2026-12-29: stash 적용은 확인 창 없이 바로 한다. 디자인에서 정했다. 지금 있는 변경과 겹치면 Git이 거절하고, 적용에 성공해야 stash를 지운다. 다만 그 뒤의 커밋과 충돌하면 파일에 충돌 표시가 남고, Git에는 이 상태의 중단이 없다.
- 2026-12-29: merge 커밋의 cherry-pick과 revert는 부모를 고르는 창에서 바로 실행하고 확인 창을 따로 두지 않는다. 디자인에서 정했다. 그 창이 대상, 현재 브랜치, 고른 쪽을 보이므로 실행 전에 확인받는다는 FR-10의 규칙을 지킨다.
- 2026-12-29: 계속은 충돌이 모두 해결됐으면 확인 창 없이 실행한다. 디자인에서 정했다. 충돌 표시가 남아 있거나 해결한 뒤 고친 파일이 있을 때만 묻는다.
- 2026-12-30: 커밋하지 않은 변경의 파일 목록, 에디터로 열기, stage와 unstage, 커밋, discard를 범위에 넣는다(FR-14). 직접 커밋하기를 범위 밖으로 둔 결정을 바꾼다. 이 기능이 없으니 너무 불편했다. diff, 파일 일부만 stage하기, amend는 계속 범위 밖이다.
- 2026-12-30: 이 화면은 탭으로 만들지 않고 그래프의 "Uncommitted changes" 행에서 연다. 탭이 이미 많다.
- 2026-12-30: 체크박스는 stage하거나 unstage할 파일을 고르는 데만 쓰고, 커밋은 stage된 것 전체를 대상으로 한다.
- 2026-12-30: 변경된 파일 수는 새 폴더 안의 파일까지 하나씩 센다. 그래프의 숫자와 화면의 목록이 맞아야 하기 때문이다. 큰 레포에서 확인이 느려질 수 있어, 자동 확인은 걸린 시간의 10배 이상 쉰다.
- 2026-12-30: 자동 확인은 파일 수가 아니라 파일마다의 상태를 비교한다. 다른 곳에서 stage해도 파일 수는 그대로다.
- 2026-12-30: discard는 확인한 뒤 파일 내용이 바뀌었으면 실행하지 않는다. 버린 내용은 Git으로 되찾을 수 없다.
- 2026-12-30: stage는 `git update-index --add --remove --replace --stdin` 한 번으로 한다. 경로를 정확히 맞추고, 전부 옮기거나 하나도 옮기지 않는다. `git add`는 지워진 파일 자리에 생긴 폴더의 파일까지 stage한다. (2027-01-01에 일부 바꿈)
- 2026-12-30: 커밋에 실패하고 HEAD가 그대로면 커밋하지 않았다고 알린다. hook이 막았다는 말은 종료 코드가 1이고 Git 자신의 오류가 아닐 때만 한다. 서명 실패는 128이다.
- 2026-12-30: `git commit`만 `LC_ALL=C` 대신 `LC_MESSAGES=C`로 실행한다. `LC_ALL=C`이면 파일을 읽는 hook이 한글에서 실패한다.
- 2026-12-30: discard는 되돌리기를 먼저 한다. 새 파일을 먼저 지우면 그 수만큼 마지막 확인과 되돌리기 사이가 길어진다.
- 2027-01-01: stage는 명령 두 번으로 나눈다. 지워진 파일은 `--force-remove`로 따로 넣는다. 추적하던 폴더가 무시된 링크로 바뀌면, 한 번에 할 때 Git이 링크 너머를 보지 않아 전체가 실패한다.
