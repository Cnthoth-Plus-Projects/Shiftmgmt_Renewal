# HANDOFF — 1.0.9 릴리스 및 현재 PC 적용

- 사용자 지시 “오케이 작업 진행하자”에 따라 패치를 커밋하고 GitHub에 동기화한 뒤 현재 PC를 업데이트했습니다. Sol 릴리스·설치·검증, Gemini 추가 제출 0회입니다.
- [정식 릴리스 v1.0.9](https://github.com/Cnthoth-Plus-Projects/Shiftmgmt_Renewal/releases/tag/v1.0.9)의 소스 커밋은 ca4d3fb38450da9161a0ef88047eae936e40063d입니다. ZIP은 59,615,500바이트, SHA-256은 d6df5275c83946001600ab397b77e335d310e82a776a750cb6b9edd315cc70fa입니다. GitHub 초안과 공개 배포판에서 받아 검증한 해시가 같습니다.
- 정식 릴리스 검사 9개, Vitest 1,686개·164개 파일, 새 설치·Chrome 검문 17개, 기존 1.0.8 자동업데이트 검문 6개를 통과했습니다.
- 1.0.8 프로그램과 운영 SQLite를 버전·날짜가 붙은 롤백 폴더에 먼저 보관했습니다. 기존 프로그램을 정상 종료한 시점의 SQLite 사본도 보존했습니다. 현재 실행 중인 1.0.9의 설치 파일 2,693개, 동일 데이터 경로, HTTP 브라우저 번들, 업무 테이블 7개의 행을 확인했습니다.
- 실제 구판 JSON은 배포용 실행본과 운영 DB 사본에서 미리보기 43개 표와 임시 사번 1,151건을 확인했습니다. Chrome에서 같은 파일의 미리보기 창과 경고를 확인했으며 원본 JSON과 롤백 DB 스냅샷의 해시가 유지됐습니다.
- REL-03의 남은 작업은 운영 관리자 미리보기 확인과 별도 승인 후 실제 DB 교체·후속 경고 검증입니다. 실제 이관을 기다리는 상태입니다.
- 기술 검증 시점의 인수인계 원문은 [릴리스 적용 전 기록](Log/20261130_MIGRATION-TEMP-CODE-01_before-v1.0.9-rollout-result-HANDOFF.md)에 보존했습니다.

## 패치 기술 검증 이력

- Task ID는 MIGRATION-TEMP-CODE-01입니다.
- 판정은 Sol 직접 보정 후 기술 검증 완료입니다. 사용자 요청 “직접 패치해”에 따라 이 작업의 보정 담당은 Sol로 전환했습니다.
- Gemini 최초 제출 1회, 재시도 0회, 누적 1회입니다. [최초 제출 원문](Log/20261130_140256_MIGRATION-TEMP-CODE-01_Gemini-initial.md)과 [Sol 직접 전환 전 보정 지시](Log/20261130_MIGRATION-TEMP-CODE-01_before-Sol-direct-HANDOFF.md)를 보존했습니다. 보정 지시 원본은 9,741바이트, SHA-256 C0150106EAA5686CB6A5033E6B017DDA86F14C705CC976489968513AD3CA0FBC입니다.
- 브랜치는 work/migration-temporary-employee-code입니다. 기준 커밋은 0393ccdb6813e24d704133f5e1f4510185461b3f입니다. 최초 제출의 제품 경로 19개 중 이번 직접 보정은 6개 파일입니다.

## 보정 결과

| 항목 | 보정 및 확인 |
|---|---|
| MIG-TEMP-D01 | 미확인 임시 번호와 실적·직접 승인·계산·검토를 양방향 대조합니다. 확인 기록 전체 삭제, 금융 연결 일부 삭제 또는 코드까지 공란으로 변경하면 기본 검사와 미리보기에서 차단됩니다. 확인 기록 키의 앞뒤 공백은 읽을 때 정규화해 복원 뒤에도 경고가 보존됩니다. |
| MIG-TEMP-D02 | 승인 이력이 없는 실적도 서로 다른 실적이 같은 키를 쓰면 결정론적으로 분리합니다. 실제 저장소 경로에서 한쪽만 승인 이력을 생성하고 다른 쪽 상태가 대기로 유지되는 회귀를 확인했습니다. |
| MIG-TEMP-D03 | 일반 V2/V3 백업의 Pool 안전 제외와 파일 메타데이터 동작을 복구했습니다. V1에서 자동 배정한 이력이 있는 재백업은 같은 Pool 보관 행을 유지합니다. |
| MIG-TEMP-D04 | 운영 카드의 미해결 번호 수와 관련 실적 수를 각각 집계합니다. 하나의 수동 임시 번호에 연결된 실적 두 건이 경고에 반영되고, 실제 번호 연결 후 두 건이 함께 줄어드는 것을 확인했습니다. |

## 검증 근거

- 실제 백업의 빈 사번 1,293건 중 Pool 142건을 분류했고, 격리 V1과 재백업 V3에서 임시 사번 1,151건을 확인했습니다. 원본 SHA-256이 같고, 승인 스냅샷 원문 3건과 수당·계산 항목·승인 이력의 행 및 금액이 보존됐습니다. 시험용 실제 자료 사본은 제거했습니다.
- Node24 타입 검사·개발 빌드 성공. 보정 관련 실행 7개 및 공백 설정 키를 포함한 대표 회귀 성공. 실제 데이터 대조는 C:\Users\pangyo\AppData\Local\Temp\shiftmgmt-temp-code-sol-final-dec7c121ffca43f1adb04609beaced69의 actual-backup-check.json, final-padded-registry-check.json에 기록했습니다.
- 최초 전체 실행은 연결 폴더 경로에서 164개 시험 파일 중 163개가 통과하고 Windows 패키지 검문 7개가 실패했습니다. 같은 검증기를 잘못된 경로로 직접 호출해 연결 경로에서는 종료 코드 0, 실제 경로에서는 1을 재현했습니다. 실제 경로 독립 실행에서는 Windows 패키지 시험 37개가 통과했습니다. 설정 키 보정과 실행 환경 변경 후 실제 경로에서 최종 전체 실행을 시작했습니다.
- 화면 검증 S17의 초기 포커스 타이머와 검문이 겹치는 경우를 확인했습니다. UI 시험은 초기 포커스가 잡힌 뒤 기존 Tab 순서를 검증하도록 바꿨습니다. 화면 코드의 기존 동작과 기존 단언을 유지합니다.

## 최종 실행 상태

- 실제 작업 경로에서 최신 소스를 기준으로 전체 Vitest 1,686개·164개 파일이 통과했습니다. 종료 코드 0, 전체 경과 510.7초입니다. 원 실행 출력은 C:\Users\pangyo\AppData\Local\Temp\shiftmgmt-temp-code-sol-final-dec7c121ffca43f1adb04609beaced69\full-vitest-physical.log에 보존했습니다.
- Node24로 브라우저 S17·S18을 재검증해 2개 통과, 실패와 예상 밖 오류 0건을 확인했습니다. 서버 stderr 0바이트이며, 사용한 번들 SHA-256은 710f3b14ce5139fcd5aced1d642f0a100fa5018833f45926c82e75893a19c60e입니다. 증거는 C:\Users\pangyo\AppData\Local\Temp\shiftmgmt-sol-ui-focus-ready-afb902887530450e8c154591491bb9fa\summary.json입니다.
- 기술 검증 당시에는 구현 변경이 작업 브랜치의 워킹 트리에 있었습니다. 릴리스와 현재 PC 적용 결과는 위에 기록했습니다.

## 직접 보정 파일 SHA-256

- ShiftMgmt_V4/scripts/ui-checks/operations.mjs 92cda72c4d22a1b4342cedc2ebb848d62e69635ebb8ce8f6f579527468079a62
- ShiftMgmt_V4/src/main/services/database-migration-service.test.ts 30704a80f5de3f36166b7db287919591e5c879b72c0f56d880fb1a5dffc3550d
- ShiftMgmt_V4/src/main/services/database-migration-service.ts c3d0fc5c7bfcf37ac6e70eb0ee5eccc1f254cd908c9747f2c99ab7c162b3daf7
- ShiftMgmt_V4/src/main/services/legacy-identity-service.ts feefbc1db18b6b05e356417f287afdef5545cd48ec3c3946aa2cb860af3b23a1
- ShiftMgmt_V4/src/shared/domain/legacy-identity.ts 1b4ba1b37f4789bf92a881b722da54597382a74f04bccf732440936c9468680c
- ShiftMgmt_V4/src/web/screens/operations-legacy-identities.ts 40bdf27bf9749b70411719d15f058c6e0a88ec9f832d9a036140c0c3d240f6a9

## 2026-12-04 Windows 설치, 자동 업데이트 및 패치노트 · REL-INSTALL-UPDATE-01

- 1.0.9 공식 ZIP의 INSTALL.cmd는 첫 검사 결과를 표시한 뒤 다음 출력까지 약 56초가 걸렸고, 설치 완료 후 앱을 자동으로 열지 않았다. 1.0.10 ZIP은 검사·복사 진행률을 보여 주고 완료하면 앱을 연다. 새 PC에는 Windows x64용 설치 마법사도 제공한다.
- 바탕 화면 바로가기로 시작할 때 최신 정식판을 확인한다. 새 버전의 무결성과 자료 호환성을 확인하고, 실행 상태가 정상일 때 새 프로그램을 활성화한다. 연결에 실패하면 이전에 검증한 설치본을 사용한다.
- 활동 이력의 패치노트에서 정식 변경 사항을 검색하고 관리자가 버전별 현장 메모를 저장할 수 있다. 사번 명부 연결, 첫 근무표와 실적·수당 안내, 인력 상세 창 중앙 배치, 대시보드 카드 글자 잘림 수정을 포함했다.
- 전체 시험 164개 파일 1,693개, ZIP 설치 점검 20개, EXE 설치 점검 21개가 통과했다. 실제 Chrome에서 첫 로그인과 패치노트 기록 보존을 확인했다. 공개한 11개 파일을 비로그인 상태로 내려받아 크기와 SHA-256을 대조했다.
- 별도 데이터 폴더에서 공식 1.0.9 실행기가 실제 GitHub 정식판을 받아 1.0.10으로 실행했다. 같은 경로의 시험 직원 행 전체가 유지됐고 SQLite 무결성 검사와 정상 종료를 확인했다. 운영 자료 복원은 REL-03에서 별도로 진행한다.
- [GitHub 정식판과 설치 파일](https://github.com/Cnthoth-Plus-Projects/Shiftmgmt_Renewal/releases/tag/v1.0.10). 배포 태그의 소스는 `94de5fb5cea3197751fee848bfc87bd9ec4d57ac`이며 후속 Windows 빌드 도구 수정은 `b246d6bd4c9f63fab1e14b060ac1454a930f223e`다. Sol 직접 구현, Gemini 최초 0회·재시도 0회·누적 0회.

## 1.0.11 월별 문서 저장과 연장근무 · 공개 완료

- OUTPUT-DIRECTORY-01를 Sol이 구현·검수했다. Gemini 초회 0, 재시도 0, 누적 0회.
- [정식판](https://github.com/Cnthoth-Plus-Projects/Shiftmgmt_Renewal/releases/tag/v1.0.11)은 소스 `09854f40d39ac895edca66a1dd73c4f74d1c9d7e`로 빌드했다. 전체 165개 시험 파일, 1705개 시험, 출시 점검 9항목, ZIP 설치 20항목, EXE 설치 21항목을 통과했다.
- 실적 확인 중 두 번의 자동 갱신을 지나도 검색·선택·스크롤을 보존했다. 두 구판 양식의 가로·세로 병합을 검증했다. 오류로 저장됐던 회신도 다시 읽었다. 합성 60건을 계산·승인하고 근무표와 품의·별첨 Excel/PDF 7개 및 최종 금액을 대조했다.
- 세 화면 크기에서 인력 상세·수정 모달의 중심 오차가 0.01px 이내였다. 의존성 감사 결과는 실행용 8→0, 전체 22→0이었다.
- GitHub 공개 자산 11개의 익명 다운로드와 해시를 확인했다. 공개 업데이트를 기존 1.0.10 설치, 기존 1.0.8 설치에서 1.0.9 캐시를 사용하는 조합에 적용하고 같은 DB 경로·검수 자료 및 SQLite 무결성을 확인했다.
- 실사용자의 회신 엑셀 원본은 개발 PC에 없어, BA41 증상은 기존 정식판에서 내보낸 양식 사본으로 검증했다.
