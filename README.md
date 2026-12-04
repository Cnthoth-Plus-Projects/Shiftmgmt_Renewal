# ShiftMgmt Renewal

교대근무표 배포, 실적 승인, 수당 계산과 문서 출력을 위한 Windows용 교대근무관리 시스템입니다. 개발 소스는 [ShiftMgmt_V4](ShiftMgmt_V4/)에 있습니다.

## 설치와 업데이트

- Windows x64와 Google Chrome이 있는 PC에서 [1.0.11 설치 마법사](https://github.com/Cnthoth-Plus-Projects/Shiftmgmt_Renewal/releases/download/v1.0.11/ShiftMgmt-1.0.11-Setup-x64.exe)를 실행하세요. [최신 릴리스와 ZIP](https://github.com/Cnthoth-Plus-Projects/Shiftmgmt_Renewal/releases/latest) · [설치 안내](ShiftMgmt_V4/docs/fresh-install.md)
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
