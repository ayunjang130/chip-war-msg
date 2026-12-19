# MSX Cup 설정 가이드 (v16)

대회 사이트: `https://market-strategy-game.onrender.com/cup/`
운영자 콘솔: `https://market-strategy-game.onrender.com/cup/admin`

처음 한 번만 하면 되는 설정(1–7)과, 대회 때마다 하는 일(8–11)로 나뉘어 있어요.

---

## 0. 먼저 알아둘 제한 4가지

1. **Firebase 무료(Spark) 요금제는 "이메일 로그인 링크"를 하루 5통만 보냅니다.** 그래서 이 방법은 기본으로 꺼져 있고, 학생들은 **Google** 또는 **이메일 + 비밀번호**로 로그인합니다. (비밀번호 계정 인증 메일은 하루 1,000통까지 무료)
2. **학교 Google 계정**(만 18세 미만으로 지정된 학생)은 학교 IT가 승인하지 않은 사이트에서 "Access blocked"가 뜰 수 있어요. 그럴 땐 **이메일 + 비밀번호**를 쓰면 됩니다. 학교 이메일 주소도 그대로 쓸 수 있어요.
3. **Render 무료(Hobby) 워크스페이스는 한 달 트래픽 5 GB까지 포함**이고, 결제수단 없이 넘기면 그 달 끝까지 사이트가 정지됩니다. v16에서 압축을 켜서 32명 한 판이 약 1 GB → 약 0.2 GB로 줄었어요. 64팀 대회 전체는 대략 2–3 GB로 예상합니다. Render 대시보드 → Billing에서 이번 달 사용량을 확인하고, 가능하면 결제수단을 등록해 두세요(초과분은 GB당 $0.15).
4. **Render 무료 서버는 CPU 0.1개**라 꽉 찬 경기(32명)는 동시에 1판 정도가 쾌적합니다. 대회 날만 유료 인스턴스(1 CPU)로 올렸다가 끝나고 내리는 걸 추천해요. 초 단위 과금이라 4시간이면 약 $0.15입니다. **인스턴스를 바꾸면 서버가 재시작되니 꼭 대회 시작 전에** 바꾸세요.

---

## 1. Firebase 프로젝트 만들기

1. https://console.firebase.google.com 접속 → **프로젝트 추가(Create a project)**
2. 이름 입력(예: `msx-cup`) → Google Analytics는 꺼도 됨 → 만들기

## 2. 로그인 방법 켜기 (Authentication)

1. 왼쪽 메뉴 **Authentication(인증)** → 시작하기
2. **Sign-in method(로그인 방법)** 탭 → **Google** → 사용 설정 → 프로젝트 지원 이메일 선택 → 저장
3. 같은 탭 → **이메일/비밀번호(Email/Password)** → 첫 번째 스위치(이메일/비밀번호) 사용 설정 → 저장
   - 그 아래 "이메일 링크(비밀번호 없이 로그인)"는 무료 요금제에선 하루 5통이라 안 켜도 됩니다.
4. **Settings(설정)** 탭 → **승인된 도메인(Authorized domains)** → 도메인 추가 → `market-strategy-game.onrender.com`

## 3. Firestore 데이터베이스 만들기

1. 왼쪽 메뉴 **Firestore Database** → 데이터베이스 만들기
2. 에디션을 고르라고 나오면 **Standard**
3. 위치: **asia-northeast3 (서울)** (나중에 못 바꿔요)
4. **프로덕션 모드**로 시작 (모든 직접 접근이 막힌 상태. 우리 서버는 관리자 키로 접근하니까 이게 맞아요)

## 4. 웹 앱 설정값 복사 → `FIREBASE_WEB_CONFIG`

1. 프로젝트 개요 옆 톱니바퀴 → **프로젝트 설정** → 일반 → 아래쪽 "내 앱" → **웹(`</>`) 아이콘**
2. 앱 닉네임(예: `msx-cup-web`) 입력 → 앱 등록 (Firebase Hosting 체크는 안 해도 됨)
3. 화면에 나오는 이 부분을 **통째로** 복사해 두세요:
   ```js
   const firebaseConfig = {
     apiKey: "...",
     authDomain: "...",
     projectId: "...",
     ...
   };
   ```
   이 값은 원래 공개되는 값이라 괜찮아요.

## 5. 서비스 계정 키 받기 → `FIREBASE_SERVICE_ACCOUNT`

1. 프로젝트 설정 → **서비스 계정(Service accounts)** 탭 → **새 비공개 키 생성** → 키 생성
2. JSON 파일이 다운로드됩니다.
3. ⚠️ **이 파일은 비밀번호와 같아요.** GitHub에 올리거나 다른 사람에게 보내지 마세요. (zip에도 안 들어 있어요)

## 6. Render에 값 넣기

Render 대시보드 → 서비스 → **Environment** → **Add Environment Variable**

| Key | Value |
|---|---|
| `FIREBASE_SERVICE_ACCOUNT` | 5번 JSON 파일을 메모장으로 열어서 **내용 전체**를 붙여넣기 |
| `FIREBASE_WEB_CONFIG` | 4번에서 복사한 `firebaseConfig` 덩어리 그대로 |
| `ADMIN_EMAILS` | 내 이메일 (여러 개면 쉼표로 구분) |
| `SESSION_SECRET` | (선택) 아무 긴 문자열 16자 이상 |

저장하면 다시 배포됩니다. **`CUP_DEV_LOGIN`은 절대 넣지 마세요** (테스트용이고, Render에선 어차피 무시돼요).

## 7. 코드 올리기 (GitHub)

1. zip을 풀고 **안에 있는 파일과 폴더 전부**를 GitHub 저장소 → Add file → Upload files에 드래그
   - 새 폴더 `cup/`, `cup-site/`도 꼭 포함 (폴더째로 끌어다 놓으면 구조가 유지돼요)
   - 파일 44개 (숨김 파일 `.gitignore`는 저장소에 이미 있으니 안 보여도 괜찮아요)
2. Commit changes → Render가 자동으로 배포 (2–3분)

---

## 8. 처음 확인하기

1. `/cup/` 접속 → **Sign in** → **Continue with Google** (ADMIN_EMAILS에 넣은 계정으로)
2. 위쪽 메뉴 **Organizer** → **System and setup**
   - Database ✓ (Connected to Firebase project …)
   - Sign-in page ✓
   - **Test the database** 버튼 → "The database works" 나오면 성공
3. **Email access**에 학생 이메일들을 붙여넣기 (줄바꿈, 쉼표, 띄어쓰기 아무거나로 구분) → Add to the list
   - 여기 있는 이메일만 로그인할 수 있어요. 지우면 그 사람은 바로 로그아웃됩니다.

## 9. 대회 만들기

1. **+ New tournament** → 이름 → Create draft (처음엔 나만 보이는 초안)
2. **Settings and prizes** 탭에서 전부 설정 → Save settings
   - **Prizes**: 1등, 2등 상금 (필요하면 Add a prize)
   - **Most teams / 팀당 최소·최대 인원**
   - **Registration opens / closes**: 접수 기간 (비우면 Publish할 때 열리고, 직접 닫을 때 닫힘)
   - **First matches start**: 첫 경기 시각
   - **Stages that start by themselves**: 기본은 "준준결승까지 자동" → 준결승·결승은 내가 시작
   - **Minutes between stages**: 자동 단계 사이 쉬는 시간
   - **Lobby opens**: 경기 몇 분 전에 입장 가능
   - **Matches at the same time**: 동시 경기 수 (서버 CPU에 맞춘 추천 숫자가 아래에 나와요)
   - **Each match**: 연습 라운드, 전략 카드, 회사 간 투자, 봇 채우기 (v17부터 락인 보너스는 없어졌고, 봇은 최소 4개 회사가 되도록 채워져요)
3. **Publish** → 학생 접수 시작
4. 접수 마감 시각이 되면 자동으로: 인원 다 찬 팀은 확정, 모자란 팀은 탈락, 대진 추첨까지
   - 직접 하려면 **Close registration** (자동 추첨 설정이면 바로 대진까지 나와요)
5. **Bracket and live** 탭
   - 단계별 시작 시각 정하기 / **Start in 3 min**
   - 경기별 **Watch**(중계 화면), **Start now**, **Pause / Resume**, **Restart**, **Enter result**(결과 직접 입력)
   - 위쪽 **Server fine / busy / overloaded** 표시를 보세요. busy·overloaded면 Settings에서 "Matches at the same time"을 줄이면 돼요.
6. **Teams** 탭: 팀 잠금 해제, 삭제, 실격 처리

## 10. 학생 쪽 흐름

1. `/cup/` 접속 → **Sign in**
   - Google, 또는 이메일 + 비밀번호 (처음이면 **New here? Create an account** → 이름·이메일·비밀번호 → 받은 인증 메일의 링크 클릭)
2. 팀장: **Create team** → 6자리 코드를 팀원에게 공유
   팀원: 코드 입력해서 **Join**
3. 팀장: **Lock team** → 잠그면 대회 끝날 때까지 팀원 변경 불가
4. 경기 시간이 되면 사이트에 **Enter match** 버튼 → 누르면 자기 팀 자리로 바로 입장 (방 코드 필요 없음)
5. 경기가 끝나면 마지막 화면에 "You move on to …" / "Your run ends here"가 나와요.

## 11. 대진 방식 (공정성)

- 한 경기 = 최대 8팀이 한 판. **상위 4팀이 진출**해서 옆 경기 상위 4팀과 다음 단계에서 만나요.
- 대진 크기 = 팀 수를 담는 가장 작은 4, 8, 16, 32, 64… (최대 256팀)
- 단계 이름: **Final**(4팀), **Semifinal**(8팀), **Quarterfinals**(16팀), 그 위는 **Round of N**
- 팀 수가 딱 안 맞을 때: 부전승 추첨 대신 **빈자리를 첫 단계 경기들에 고르게 나눠요** (경기 크기 차이 최대 1팀)
  - 50팀 → 첫 단계 8경기: 7, 7, 6, 6, 6, 6, 6, 6팀
  - 10팀 → 준준결승 5팀 + 5팀
  - 5–8팀 → 준결승 1경기부터
  - 첫 경기에 4팀 이하면 겨룰 게 없으니 경기 없이 전원 진출 (이게 부전승)
- 순위: 팀 가치 → 같으면 회사 자체 가치 → 매출 → 그래도 같으면 추첨(경기·팀별로 정해진 값). 게임 마지막 순위표도 똑같은 순서예요.
- 봇은 빈자리만 채우고 순위·진출에는 안 들어가요. 실격 팀은 항상 꼴찌, 진출 불가.
- 결승 = 4팀, 1–4위 결정, 상금은 설정한 대로 (기본 1·2등)
- 사진의 64팀 예: 8경기(Round of 64) → 4경기(Round of 32) → 2경기(준준결승) → 8팀 1경기(준결승) → 4팀 결승 → 1·2등 상금

## 12. 대회 날 체크리스트

- [ ] (추천) 대회 **시작 전에** Render 인스턴스를 1 CPU로 올리기 (바꾸면 재시작됨)
- [ ] 이번 달 트래픽 확인, 가능하면 결제수단 등록
- [ ] 대회 중에는 **GitHub 업로드·배포 금지** (진행 중인 경기가 끊겨요)
- [ ] UptimeRobot 핑 켜 두기 (무료 서버가 잠들지 않게)
- [ ] 학생들이 학교 와이파이에서 **한꺼번에** 비밀번호 계정을 만들면 Firebase가 한 시간에 100개까지만 받아요. 계정은 미리(집에서) 만들어 두라고 안내하기
- [ ] Bracket and live 탭의 서버 상태 확인
- [ ] 경기가 끊기면(Interrupted): **Restart** 또는 **Enter result**

## 13. 문제 해결

| 증상 | 해결 |
|---|---|
| "Access blocked: Your institution's administrator…" | 학교 Google 계정 차단 → 이메일 + 비밀번호로 로그인 (학교 IT에 승인 요청도 가능) |
| 카카오톡 안에서 링크를 열었더니 Google 로그인이 안 됨 | 로그인 창의 "Open this page in your browser" 누르기, 또는 이메일 + 비밀번호 |
| "This website isn't on Firebase's list of authorized domains" | 2-4번 승인된 도메인 확인 |
| "That sign-in method isn't turned on in Firebase" | 2번에서 그 로그인 방법 사용 설정 |
| 사이트에 "MSX Cup can't reach its database…" | `FIREBASE_SERVICE_ACCOUNT`에 JSON 전체가 들어갔는지 확인 (서버가 20초마다 다시 시도) |
| 인증 메일이 안 옴 | 스팸함 확인 → 로그인 창의 "Send it again" |
| 비밀번호를 잊음 | 로그인 창의 "Forgot password?" |
