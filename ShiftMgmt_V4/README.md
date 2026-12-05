# 교대근무관리 시스템 (ShiftMgmt)

Windows PC 한 대에서 사용하는 교대근무·실적·수당 관리 프로그램입니다. 로컬 Node 서버와 설치된 Google Chrome으로 동작합니다.

인력·근무지 등록 → 근무표 Excel 생성 → 원본 Excel 실적 가져오기 → 실적 검토/승인·수당 계산 → 품의서·별첨1·별첨2 A4 출력 흐름을 제공합니다. 운영 관리에서 계정·요율·양식·폴더·백업 등을 관리하며 시스템/다크 테마를 지원합니다. 실적은 Excel로만 가져오고 승인된 계산은 저장 시점의 정책·금액을 보존합니다.

새 PC에서는 [최신 정식판 다운로드](https://github.com/Cnthoth-Plus-Projects/Shiftmgmt_Renewal/releases/latest)를 열고 페이지 아래 **Assets(첨부 파일)**에서 이름이 `-Setup-x64.exe`로 끝나는 설치 마법사를 받으세요. ZIP을 사용하려면 같은 곳에서 `-win-x64.zip` 파일을 받고 **모두 압축 풀기** 후 `INSTALL.cmd`를 실행하세요. Node는 설치 파일에 포함되어 있으며 Chrome은 별도로 필요합니다. [새 PC 설치 안내](docs/fresh-install.md)

기존 사용자는 프로그램을 완전히 종료한 뒤 바탕화면 바로가기로 다시 실행하면 호환되는 최신 정식판을 자동으로 확인합니다. 기존 ShiftMS 0.5.8 자료는 JSON 복원으로 가져옵니다. 이 소스의 버전과 변경 사항은 [현재 버전](VERSION)과 [1.0.14 패치노트](release-history/v1.0.14/RELEASE_MANIFEST.json)에서 확인할 수 있습니다.

EXE 설치 마법사는 [Inno Setup](https://jrsoftware.org/)으로 만듭니다. 고정한 공식 compiler와 검증된 기존 ZIP을 사용하며 앱 파일은 변경하지 않습니다. 설치자가 Windows 프로그램 제거를 제공하고 DB·업무 자료는 유지합니다.

개발에는 Windows x64, Node24와 npm, Google Chrome이 필요합니다.

```powershell
npm ci
npm run dev
```

개발 실행은 빌드·서버·Chrome을 시작합니다. 테스트 계정 자동입력은 개발 빌드와 명시적 developmentPreview=1 환경에서만 제공하며, 정식 빌드에는 표시하지 않습니다. 운영 데이터로 개발 검증을 하지 마세요.

```powershell
npm run build
npm run typecheck
npm run lint
npm test
npm run validate:map
npm run smoke
```

버전별 패치노트는 `release-history/v버전/RELEASE_MANIFEST.json`에 기록합니다. 사용자는 설치한 앱의 **활동 이력 → 패치노트**에서 변경 사항을 조회하고 이 PC에서 확인한 내용을 덧붙일 수 있습니다. GitHub 정식 공개 시에는 ZIP 옆에 생성된 `RELEASE_NOTES.md`를 릴리스 본문으로 사용하세요. ZIP 안에도 같은 파일이 들어 있습니다.

배포 담당자는 소스를 커밋하고 같은 버전 태그를 만들기 전에 npm run release:check를 실행합니다. npm run release:package -- [새 출력 경로]로 Node 포함 ZIP·SHA256·매니페스트·빌드 기록을 만듭니다. npm run release:smoke -- [ZIP 절대 경로]는 격리된 TEMP에서 실제 설치와 Chrome 첫 로그인·종료/재시작 및 거절 검문을 수행합니다. 이 검문은 실제 사용자의 데이터 폴더나 바탕 화면을 사용하지 않습니다. 검증된 ZIP으로 `release:exe`를 실행해 Setup-x64.exe를 만들고 같은 설치 시험에 `--setup-exe=절대경로`를 추가합니다. 두 형식의 설치 확인과 이전 판 업데이트 검증을 마친 뒤, ZIP과 EXE를 모두 첨부하고 소스 커밋을 대상으로 정식 릴리스를 공개합니다.

기본 접속 주소는 http://127.0.0.1:8734 이며 외부 네트워크에 공개하지 않습니다. 정식 설치 자료는 %LOCALAPPDATA%\ShiftMgmt_V4 에 별도 보관됩니다. 운영 관리의 백업 기능으로 백업하고 별도 저장소에도 보관해 주세요. JSON3 백업은 구판 프로그램에서 복원할 수 없습니다.

실행 의존성은 ExcelJS·Chokidar·Playwright이며 정확한 버전은 package-lock.json에 고정합니다. 브라우저는 자동 다운로드하지 않습니다. 배포 ZIP에는 Node·글꼴 라이선스 및 실행 의존성의 원래 라이선스를 포함합니다. ZIP 설치 도구는 Windows 코드서명된 설치 프로그램이 아닙니다.
