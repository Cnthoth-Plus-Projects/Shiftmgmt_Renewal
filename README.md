# ShiftMgmt Renewal

교대근무표 배포, 실적 승인, 수당 계산과 문서 출력을 위한 Windows용 교대근무관리 시스템입니다. 개발 소스는 [ShiftMgmt_V4](ShiftMgmt_V4/)에 있습니다.

## 설치와 업데이트

- **처음 설치할 때**는 Windows x64 PC에 Google Chrome을 준비한 뒤 [최신 정식판 다운로드](https://github.com/Cnthoth-Plus-Projects/Shiftmgmt_Renewal/releases/latest)를 여세요. 페이지 아래 **Assets(첨부 파일)**에서 이름이 `-Setup-x64.exe`로 끝나는 파일을 받아 두 번 클릭하세요.
- **ZIP으로 설치할 때**는 같은 페이지에서 이름이 `-win-x64.zip`으로 끝나는 파일을 받으세요. 마우스 오른쪽 버튼으로 **모두 압축 풀기**를 선택한 뒤, 풀린 폴더에서 `INSTALL.cmd`를 두 번 클릭하세요. [새 PC 설치 안내](ShiftMgmt_V4/docs/fresh-install.md)
- 설치된 프로그램은 바탕화면 바로가기로 실행합니다. 현재 PC의 자동업데이트 및 구판 JSON 미리보기 검증 결과는 [HANDOFF.md](HANDOFF.md)에 있습니다.

## 다음 패치

1. [TODO.md](TODO.md)에서 현재 작업과 승인 범위를 확인합니다.
2. 최신 GitHub main을 기준으로 작업하고, [제품 불변식](07-invariants-and-pitfalls.md)과 [업무 규칙](docs/02-business-rules.md)을 확인합니다.
3. [제품 개발·검증 안내](ShiftMgmt_V4/README.md)에 따라 변경 범위를 확인합니다. 릴리스할 때는 [GitHub Releases](https://github.com/Cnthoth-Plus-Projects/Shiftmgmt_Renewal/releases)를 사용합니다.

## 문서와 이력

| 찾는 내용 | 문서 |
|---|---|
| 현재 계획과 검증 결과 | [TODO.md](TODO.md), [HANDOFF.md](HANDOFF.md) |
| 작업 권한과 핸드오프 절차 | [AGENTS.md](AGENTS.md), [PROTOCOL.md](PROTOCOL.md) |
| 리뉴얼 조사·업무 규칙·설계 | [설계 문서 안내](docs/00-README.md) |
| 완료된 단계의 작업·검증 자료 | [Phase 0](docs/Phase0/), [Phase 1](docs/Phase1/), [Phase 2.5](docs/Phase2.5/) |
| 화면 시안 | [시안](docs/시안/) |
| 과거 작업과 실행 증거 | [Log](Log/), [.ai/reports](.ai/reports/) |

이전 현황 보고서와 종료된 하네스 작업 사본은 [문서 정리 전 커밋](https://github.com/Cnthoth-Plus-Projects/Shiftmgmt_Renewal/tree/91ceed1733b1661decda8947283c486a1c04e7ba)에서 확인할 수 있습니다.

과거 로그에 적힌 원래 파일 경로는 [루트 이동 전 커밋](https://github.com/Cnthoth-Plus-Projects/Shiftmgmt_Renewal/tree/e147e9cf4bbd6df51cdf6ca6b0b883e285d26285)에서 따라갈 수 있습니다.
