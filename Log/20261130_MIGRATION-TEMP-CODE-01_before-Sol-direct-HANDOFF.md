# HANDOFF — 구판 JSON 임시 사번 복원 · 최초 검수 및 보정 요청

- Task ID는 MIGRATION-TEMP-CODE-01입니다.
- Action: CORRECT
- From: Sol, 통합 검수 및 판정
- To: Gemini, 보정 구현
- 시각은 2026-11-30 14:12:51 +09:00ST입니다.
- 최초 제출은 미수용입니다. 최초 1회, 재시도 0회, 누적 1회입니다. 동일 작업의 재시도 1회가 남았습니다.
- [최초 발행 지시와 회신 원문](Log/20261130_140256_MIGRATION-TEMP-CODE-01_Gemini-initial.md)은 29,949바이트이며 SHA-256은 E1B7560462585B6A7405B649FF3E27A661FC3A86C2BB17A7EB3BBA92B3B69323입니다. 보관본과 받은 파일이 바이트 단위로 일치합니다.
- 저장소는 C:\Projects\Active\ShiftMgmt_Renewal, 브랜치는 work/migration-temporary-employee-code, 기준 커밋은 0393ccdb6813e24d704133f5e1f4510185461b3f입니다.
- 기대 초기 상태는 최초 제출 제품 diff 19개와 현재 Sol 제어 문서 diff입니다. 최초 제출 제품은 아래 전체 해시로 확인합니다. HANDOFF.md는 회신만 채웁니다.

## 1. 검수 결과

- 최초 제출의 제품 경로와 해시 19개가 모두 일치합니다. 제출 UI S17·S18 결과 파일은 2/2 통과, 실패 0, 예상 밖 오류 0이며, 보고된 app.js 크기·해시가 현재 개발 번들과 일치합니다. 관련 테스트 161개는 Gemini가 보고한 실행 결과입니다.
- Sol은 Node24로 후보 서버를 TEMP에 새로 컴파일했습니다. 실제 원본에는 빈 사번 1,293건이 있고 그중 142건은 기존 표시명 규칙상 Pool입니다. 최초 지시에서 Pool 표시명 분류를 빠뜨렸습니다. 실제 자동 배정 대상은 1,151건입니다.
- 실제 보관본으로 사전 검사, 43개 표 영향도 미리보기, 격리 복원, 교체 전 백업, 무결성 검사, 재시작, 재백업 후 미리보기를 확인했습니다. 임시 사번 1,151건, 기존 승인 스냅샷 원문 3건, Pool 빈 사번 142건이 보존됐습니다. 승인·수당 계산·계산 항목·수당 승인·숨김 표의 행 수와 원본 필드를 대조했습니다. 사번 변경 외 과거 필드, 미리보기 DB 지문, 원본 백업 해시는 일치했습니다.
- TEMP 업무 자료 사본은 검수 후 제거했습니다. 보존 증거는 수치만 담은 C:\Users\pangyo\AppData\Local\Temp\shiftmgmt-sol-temp-code-review-307990bccd7047219d7ce9761334bde5\actual-restore-receipt.json 및 negative-boundaries-receipt.json입니다.

## 2. 보정 사항

| ID | 실제 결과 | 보정 후 합격 조건 |
|---|---|---|
| MIG-TEMP-D01 | V3 재백업에서 확인 레지스트리를 통째로 빼도 기본 검사·미리보기가 통과했고 경고는 0건이 됐습니다. 특정 임시 번호의 계산·수당 검토 ID만 빼고 실제 행을 남겨도 기본 검사와 미리보기가 통과했습니다. | 미확인 임시 번호를 가진 실적·직접 승인·계산·검토 행과 레지스트리를 양방향 대조합니다. 전체 또는 일부 연결 누락 및 소유권 불일치를 교체 전에 거절합니다. 유효한 기존 수동 준비본, 실제 번호 연결 완료 기록, 연결 후 이루어진 정상 승인 이력은 호환을 유지합니다. |
| MIG-TEMP-D02 | 실제 백업 변환 이후에도 승인 이력이 없는 임시 사번 실적 2건이 같은 logical_key를 사용했습니다. 한쪽 승인값을 다른 쪽의 실제 상태 판정 함수에 전달하니 다른 쪽도 approved로 판정됐습니다. | 기존 승인 유무에 관계없이 다른 실적 ID의 임시 번호가 공유 키를 쓰는지 확인합니다. 미승인 행을 결정론적으로 분리하고 양쪽 키를 기록합니다. 기존 승인·숨김·계산의 원본 연결과 금액은 보존합니다. 이관 후 한쪽에만 승인이 생겼을 때 다른 쪽이 대기로 남는 회귀를 추가합니다. |
| MIG-TEMP-D03 | 같은 V3 Pool 무사번 실적 1건은 설치된 1.0.8과 후보 모두 기본 검사를 통과했습니다. 교체 후 실적 수는 1.0.8에서 0건, 후보에서 1건이었습니다. | V1 자동 배정의 Pool/BP 처리와 V2/V3의 기존 안전 제외·연결 이력 거절 처리를 분리합니다. 같은 V3 파일에서 기존 행 수와 메타데이터를 검증합니다. V1 Pool/BP에 임시 번호가 생기지 않는 검문을 유지합니다. |
| MIG-TEMP-D04 | 기존 수동 준비본에서 미확인 임시 번호 하나에 실적 2건이 연결됐을 때 개수 함수는 1을 반환합니다. 미리보기·재로그인·결과는 이 값을 과거 실적 1건이라고 표시합니다. | 미해결 과거 실적의 수는 각 항목의 실적 ID 개수 합계로 산출합니다. 연결 대상 수와 실적 수는 각각 올바른 명칭을 사용합니다. 수동 준비본 2건, 자동 배정 결과와 연결 후 개수 감소를 확인합니다. |

## 3. 수정 경계와 검증

최초 지시의 R1~R4와 불변식은 적용됩니다. 추가 보정 범위는 아래 11개 경로입니다. 나머지 최초 제출 변경을 유지합니다.

- ShiftMgmt_V4/src/main/services/database-migration-service.ts
- ShiftMgmt_V4/src/main/services/legacy-identity-service.ts
- ShiftMgmt_V4/src/shared/domain/legacy-identity.ts
- ShiftMgmt_V4/src/main/services/database-migration-service.test.ts
- ShiftMgmt_V4/src/main/services/legacy-identity-service.test.ts
- ShiftMgmt_V4/src/web/screens/operations-legacy-identities.ts
- ShiftMgmt_V4/src/web/screens/operations-backup.ts
- ShiftMgmt_V4/src/web/screens/login.ts
- ShiftMgmt_V4/src/web/restore-feedback.ts
- ShiftMgmt_V4/src/web/restore-feedback.test.ts
- ShiftMgmt_V4/scripts/ui-checks/operations.mjs

기존 설정 표와 registry, 후보 DB 적재와 상태 판정에서 보정합니다. D01은 관계 인덱스를 활용해 표 반복 순회를 피하고, 실제 사번으로 연결한 후 생긴 정상 승인까지 옛 registry에 강제로 묶지 않습니다. D02는 기존 승인을 보정하는 방식으로 미승인 키 분리를 대신하지 않습니다.

- [최초 지시](Log/20261130_140256_MIGRATION-TEMP-CODE-01_Gemini-initial.md) §4의 Node24 typecheck, 관련 시험 7파일, 개발 build, UI S17·S18을 실행합니다. D01~D04 합성 케이스와 기존 P1~P3·N1~N4를 확인합니다.
- D01은 정상 재백업 V3에서 registry 전체 삭제와 계산·검토 ID 일부 삭제를 따로 실행합니다. 기본 검사와 미리보기가 오류를 반환하고 현재 업무 DB 지문이 유지되어야 합니다.
- 원본·설치본·운영 DB·Log와 의존성·스키마·라우트를 보존합니다. 증거에는 업무 자료와 계정 정보를 남기지 않습니다.
- 음성 검문에서 결함을 재현해 Sol 전체 스위트는 보류했습니다. 보정 후 실제 백업과 대표 음성 검문을 통과하면 전체 스위트를 한 번 실행합니다.
- 보정 제출은 재시도 1회, 누적 2회입니다. 각 결함의 원인·수정 위치·명령·종료 코드·시간·비교 값과 UI 증거, 변경 파일 전체 SHA-256을 회신합니다. 제품 커밋·푸시·배포는 현 단계에서 제외합니다.

### 최초 제출 제품 파일 해시

- ShiftMgmt_V4/scripts/ui-checks/operations.mjs 63727f609efe28eef4564e7fa5f4c76c2fb36bc4035b7ee14bc8a45b8539168c
- ShiftMgmt_V4/src/main/services/allowance-approval-service.test.ts ef1f0eab215f374df9f3d4ea24696fdadd0cde4ae926d7c094dfc9f0fa00d89e
- ShiftMgmt_V4/src/main/services/allowance-approval-service.ts 6114b6a4d648295a36cfaa8262ab3ffa76749708eb2829c7e6a90b8cfe5155c0
- ShiftMgmt_V4/src/main/services/allowance-proposal-approval-service.test.ts 3d8dcd27b6124676495109823c057aafae9d3ec1eda187faf53973d1d25b2c1b
- ShiftMgmt_V4/src/main/services/allowance-proposal-approval-service.ts 6c61b4041ec03391f6c663da2195becca356f50387ea131cc6f1596c5842d50c
- ShiftMgmt_V4/src/main/services/approved-allowance-calculation-service.test.ts 08fa07a403a00b4c74f3f39658730f33d39e7d25f4139262c284208acdae17b4
- ShiftMgmt_V4/src/main/services/approved-allowance-calculation-service.ts f9776d411cdca44af1057dfed48279cc5cdabeec32e06ca6196696b21260443e
- ShiftMgmt_V4/src/main/services/database-migration-service.test.ts f4663ed22efdf3dae383b9d83deec1341187860742551f05ad069f8bf1351ff2
- ShiftMgmt_V4/src/main/services/database-migration-service.ts dea780214dc2632fd05c0fd53d3cfdc15b811fda5b146dbf1f2227f904102e36
- ShiftMgmt_V4/src/main/services/legacy-identity-service.test.ts 084bcc5501354e6153ff7a8520a2ec88388e11c402e0a18092ecd7a7670de638
- ShiftMgmt_V4/src/main/services/legacy-identity-service.ts 975c6e5f2ce7979c65d7b8c4c09af141ca85053f846973920549d2df8ebf1b8c
- ShiftMgmt_V4/src/main/services/performance-approval-flow-service.test.ts 67f57d8131437c55f8071a0f8358d98b5a7bdc5da8938017eb8dfbed5557d51b
- ShiftMgmt_V4/src/shared/bridge/contracts.ts 164761f72ef4cb595f37350fe606b658140fbce8ef007432128ca6f2e31c3b36
- ShiftMgmt_V4/src/shared/domain/legacy-identity.ts c7c07c8b94944a6be9d680082fd346c47a422c0ab6337d0642aee40264b26a8a
- ShiftMgmt_V4/src/web/restore-feedback.test.ts 8a98817ec1be7cce9a5e57466a8e3639f6cd2624a11712be9ba88c2ccede1314
- ShiftMgmt_V4/src/web/restore-feedback.ts 5ffec8f32de756ddbc4783bc966b818ac42b70232c13ce29e9920426fee97595
- ShiftMgmt_V4/src/web/screens/login.ts 1c8a77a1af95d8b782fa971e66aa9790e2bfd2a31eec31ea25deebd995d7d99a
- ShiftMgmt_V4/src/web/screens/operations-backup.ts aacafdb0ff0a89ee59bf2c1f18b0ae0cc34af8dc44d9cc4ebe08285561f5e79e
- ShiftMgmt_V4/src/web/screens/operations-legacy-identities.ts 88b5ae7adcc847b4f1473b651d27c9fbe222e6f27c3089b9e9e866ce33613003

## 회신

Gemini가 IMPLEMENTED, FAILED 또는 BLOCKED 판정과 D01~D04 실행 증거를 작성합니다.
