# HANDOFF — 구판 JSON 복원에서 임시 사번 부여와 경고

- Task ID는 MIGRATION-TEMP-CODE-01입니다. 최초 구현과 재시도에 같은 ID를 사용합니다.
- Action: IMPLEMENT
- From: Sol, 설계 및 독립 검수
- To: Gemini, 구현 및 제출 검증
- 발행 시각은 2026-11-30 13:18:23 +09:00ST입니다.
- 작업 상태는 READY_TO_CODE입니다. 최초 제출 0회, 재시도 0회, 누적 0회입니다. 최초 제출 후 Sol이 결과를 확인합니다.
- 프로젝트 경로는 C:\Projects\Active\ShiftMgmt_Renewal입니다. 기존 연결 경로를 통해 Git에서 표시되는 실제 루트는 C:\Projects\Active\ShftMgmt_Renewal입니다.
- 기준 브랜치는 work/migration-temporary-employee-code, 기준 커밋은 0393ccdb6813e24d704133f5e1f4510185461b3f입니다.
- 착수 시 제품 diff는 0입니다. 기존 제어 변경은 .ai/task-plan.json, 07-invariants-and-pitfalls.md, CLAUDE.md, HANDOFF.md, TODO.md 수정 및 Log/20261130_before-migration-temp-code-HANDOFF.md 추가입니다. 제어 문서는 이 상태를 유지하고 HANDOFF.md의 회신만 채웁니다.
- [이전 핸드오프 원본](Log/20261130_before-migration-temp-code-HANDOFF.md)은 2194바이트이며 SHA-256은 A35BB3C5516318A6933D5B062C61EEA17338B0FB01483AC778FEE9234CB22462입니다. 기존 기록은 Git 기준과 함께 보존합니다.

## 1. 목표와 확인한 원인

사용자가 확인한 구판 V1 백업에서 사번이 비어 있는 실적을 임시 번호로 보존합니다. 영향도 미리보기에서 대상과 주의 사항을 설명하고, 복원 완료 후 재로그인 안내와 운영 관리의 사번 확인 목록에서도 경고합니다. 운영 적용과 실제 DB 교체는 별도 승인 범위입니다.

1.0.8 설치본의 checkDatabaseMigrationRequirements는 39개 표의 기본 검사를 통과했고, 같은 파일의 previewDatabaseMigrationUpdate는 격리 DB에서 LEGACY_MISSING_CODE_LINKED_HISTORY로 재현됐습니다. 이어 Node24에서 기존 N7 차단 시험과 수동 임시 사번 보존 시험을 실행해 선택한 2건이 통과했습니다. 원본 SHA-256과 격리 DB 지문은 전후 일치했습니다. 앱에서 보이는 문구는 DB 반영 실패가 아니라 미리보기 후보 생성 단계의 보호 오류입니다.
계수만 전달합니다. 실제 파일에는 사번이 비어 있는 비Pool·비BP 실적 1,293건, 직접 연결된 승인·계산·수당 승인 각각 3건, 다른 사람 승인과 위치 키만 겹치는 실적 2건이 있습니다. 한 이름은 유효 사번과도 일치하지만, 이름만으로 자동 연결하지 않는 것이 이번 요구사항입니다. 검수는 합성 자료로 먼저 진행하고 실제 백업은 Sol의 로컬 격리 검수에만 사용합니다.

## 2. 수정 허용 범위

경로는 모두 ShiftMgmt_V4/ 기준입니다. 필요한 경로만 수정합니다.

| 대상 | 변경 범위 |
|---|---|
| src/main/services/database-migration-service.ts | V1 후보 변환 연결, 미리보기·실행 공통 집계와 경고 |
| src/main/services/legacy-identity-service.ts, src/shared/domain/legacy-identity.ts | 기존 registry 구조에서 자동 임시 번호, 검증, 목록·실제 사번 연결 보존 |
| src/shared/bridge/contracts.ts | 기존 미리보기·복원 결과에 선택적 집계 필드 추가 |
| src/web/screens/operations-backup.ts, operations-legacy-identities.ts | 미리보기 오류 반복 방지, 완료 안내, 기존 관리자 경고·목록 |
| src/web/restore-feedback.ts, src/web/screens/login.ts | 복원 직후 같은 탭의 내역에 숫자만 전달하고 재로그인 화면에 경고 |
| src/main/services/approved-allowance-calculation-service.ts, allowance-approval-service.ts, allowance-proposal-approval-service.ts | 임시 번호로 새 지급 처리를 시작하는 경로에 필요한 최소 검문 |
| src/main/services/database-migration-service.test.ts, legacy-identity-service.test.ts, performance-approval-flow-service.test.ts, approved-allowance-calculation-service.test.ts, allowance-approval-service.test.ts, allowance-proposal-approval-service.test.ts | 변경된 복원 계약과 기존 불변식에 대한 회귀 |
| src/web/restore-feedback.test.ts, scripts/ui-checks/operations.mjs | 합성 V1과 실제 화면·HTTP 동작 검증 |

위 표의 같은 행에서 접두 경로를 생략한 파일은 앞선 파일과 같은 디렉터리입니다. 여기에 없는 경로·의존성·스키마·릴리스 메타데이터·서버 라우트 변경은 범위 밖입니다. 원본 백업과 설치본, 운영 DB, Archive의 V3.4 원본, 레거시 CLI migrate-legacy-identities.mjs는 읽기 전용으로 취급합니다. 제품 커밋, 푸시, 배포 및 운영 자료 교체는 현재 범위에 없습니다.

## 3. 요구사항과 구현 순서

### R1. V1 원본의 기본 검사를 유지하고 미리보기·복원에 동일한 변환을 적용

- parseAndValidateBackupJson으로 원본의 스키마·키·레지스트리를 먼저 검증하고, 그 원본 바이트의 SHA-256을 그대로 토큰에 사용합니다. previewDatabaseMigrationUpdate와 runDatabaseMigrationUpdate가 공유하는 후보 import 직전에 같은 변환을 호출합니다. 1단계가 통과한 파일의 미리보기가 성공하면 기존 표 영향도 모달과 확인 버튼이 실제로 나타납니다.
- 비Pool·비BP이고 사번이 비어 있는 V1 실적을 모두 대상으로 삼습니다. V2/V3 원본의 기존 불완전 자료 거절·안전 제외, 정상 사번, BP/Pool 판정, 기존 prepared backup과 수동 스크립트 계약을 보존합니다. 이전 준비본에 유효한 registry가 있으면 보존하고, V1에서 아직 사번이 비어 있는 적격 실적만 보충합니다. 일반 XLSX 인테이크 규칙을 변경하지 않습니다.
- 예전 미리보기 오류는 새 시도 시작 시 미리보기 영역에서만 지웁니다. 상태 토큰·generation·세션 만료 확인을 유지하고, 현재 시도 오류 한 건만 표시합니다.

### R2. 번호·스냅샷·관계의 보존

- 기존 LEGACY-UNKNOWN- 접두어와 legacy_identity_mappings_json 레지스트리를 사용합니다. 검증된 원본 SHA-256과 실적 ID를 바탕으로 안정적인 임시 번호를 생성합니다. 동일 입력으로 미리보기·복원을 하면 같은 번호가 나와야 합니다. 전체 후보·기존 코드 및 registry의 ID/번호 충돌을 검사하고 실제 사번을 덮어쓰지 않습니다. 이름만으로 인력 명부와 자동 연결하거나 동명이인을 합치지 않습니다. 매핑은 실적 단위의 보수적인 증거를 따릅니다.
- 기존 prepareLegacyIdentityBackup은 수동 검토 호출의 호환성을 유지합니다. 기존 공유 식별자·스냅샷 검증을 재사용하고 자동 처리와 수동 처리의 차이를 명시합니다. 자동 항목의 동일 이름은 분리된 실적 ID를 근거로 허용할 수 있으며, ID와 임시 번호, 각 후속 행 소유권은 유일해야 합니다. 기존 registry의 수동 입력·출력·무결성 검문과 백업 왕복 동등성을 보존합니다.
- 승인 및 수당 행은 entry_id, performance_entry_id, performance_approval_id, calculation_id로만 소유권을 확인하고 직접 연결된 자신의 빈 코드만 일관되게 채웁니다. 승인 스냅샷에서 필요한 employeeCode만 보정하고 기존 스냅샷 원문을 registry로 보존합니다. 수당 계산 스냅샷, 세부 항목, 금액, 시급, 요율, 상태, 감사 기록, 파일 및 업무 ID는 그대로 유지합니다.
- logical_key에 타인의 승인만 연결된 미승인 실적은 타인의 승인을 붙이지 않습니다. 현재 실적을 분리해야 할 때 기존 logicalKeyChanges와 같은 감사 기록을 남기고, 재현 가능한 독립 키를 해당 행에 부여합니다. 직접 연결 승인 또는 숨김 행에 서로 모순된 소유권이 있으면 자료를 수정하기 전 안전하게 오류를 반환합니다. 이름/키만 보고 다른 승인·숨김 기록을 갱신하거나 지우지 않습니다.
- performance_files의 기존 행 수와 승인 수는 위 보존 동작으로 줄어들지 않습니다. 캐시 preview_json의 사번을 바꿀 때는 파일·행 식별자 또는 근무일·원본 행 등으로 하나의 실적과 일치하는 행만 갱신합니다. 매핑이 불확실한 캐시값은 원문을 유지하고, DB와 사번 확인 목록에서 실제 대상 정보를 표시합니다.
- 프로듀서가 만든 registry와 실제 후보 행을 validateLegacyIdentityBindings로 검증합니다. 대량 자료에서 ID 인덱스를 사용하고 각 실적마다 백업 파일 전체를 반복 순회하는 구조는 피합니다. 정상 후보의 1,293건 규모에서 중간 삭제·조용한 제외가 없도록 확인합니다.

### R3. 미리보기와 완료 경고

- 기존 warningMessages에 임시 번호 대상 실적 수와 실제 사번 확인 방법을 넣습니다. 기존 알림과 표 개수, 클릭·키보드·확인 토큰은 유지합니다. 미리보기와 성공 결과 타입에 pendingLegacyIdentityCount처럼 명확한 선택 필드를 추가합니다. 숫자는 미확인 상태의 registry에서 실제로 계산합니다.
- 기존 restore-feedback은 복원 성공 시점에서 재로그인까지 안내를 보존합니다. 미확인 실적 수만 기입하고, 이름·사번·경로·금액을 로그인 전 화면의 상태에 싣지 않습니다. 이전에 저장된 완료 안내도 정상 표시합니다. 애플리케이션이 재로그인을 바로 요구하지 않는 경로의 복원 완료 결과에도 동일 경고를 보여줍니다.
- 운영 관리 → 설정 → 백업·복원의 기존 관리자 사번 카드에 미확인 실적 수와 실제 사번 연결 행동을 표시합니다. 재로그인과 재시작 뒤에도 DB에서 다시 표시하며, 확인된 항목만 미확인 수에서 빠집니다. 같은 이름을 구분할 수 있게 선택 항목에 필요한 근무일·근무지 정보를 표시합니다. 1,293건을 사람 수라고 표시하지 않습니다. 기존 관리자 권한·연결 사유·명시 확인·한 번 연결과 완료 이력 보존을 유지합니다.

### R4. 신규 승인·수당 계산 제한

- 현재 performance-approval-flow-service의 미확인 사번 신규 실적 승인 차단을 유지하고 실제 API/서비스 경로에서 검증합니다. 임시 번호의 기승인 금액은 조회할 수 있고 기존 계산을 반환하는 경로도 유지합니다. 승인 기록만 있고 계산이 없는 경우 새 계산 작성 진입점은 실제 사번 연결을 안내하고 실패해야 합니다.
- 새 수당 승인이나 품의 승인 대상으로 미확인 번호가 포함되면 처리 전에 명확히 거절합니다. 혼합 배치는 일부만 처리하지 않습니다. 기존 승인액·기승인 행 조회·종결된 결과 재조회와 일반 정상 사번 계산은 보존합니다. 품의 차단은 파일 출력·백업 등 부수 효과 전에 이뤄져야 합니다. 기존 계산식이나 세부 항목을 수정하지 않습니다.

## 4. 확인 및 실행

착수 전 브랜치와 전체 기준 SHA, 현재 TODO ID와 .ai/task-plan.json 해시, 제어 변경 목록, 설치본 Node24와 기존 의존성 유무를 확인합니다. 설치 환경에 접근하거나 필수 경계를 확인할 수 없으면 사유를 회신합니다. 기존 1.0.8에서 원본 파일로의 차단은 Sol이 이미 격리 재현했으므로 실제 개인 자료는 사전 준비에 사용하지 않습니다.

앱 폴더에서 다음 명령을 실행합니다. npm-cli.js와 설치본 runtime/node.exe는 인터프리터·실행 도구로만 사용합니다. 새 합성 자료, 로그 및 캡처는 전용 TEMP 작업 폴더에 둡니다. 기존 테스트가 생성하는 Git ignored artifacts/tests와 개발 빌드 dist만 기존 경로를 사용합니다.

~~~powershell
Set-Location -LiteralPath 'C:\Projects\Active\ShiftMgmt_Renewal\ShiftMgmt_V4'
$node24 = Join-Path $env:LOCALAPPDATA 'Programs\ShiftMgmt_V4\runtime\r\node.exe'
$npmCli = Join-Path (Split-Path (Get-Command npm.cmd).Source -Parent) 'node_modules\r\npm\bin\r\npm-cli.js'
$env:Path = "$(Split-Path $node24 -Parent)$([IO.Path]::PathSeparator)$env:Path"
& $node24 $npmCli run typecheck
& $node24 $npmCli run test -- src/main/services/database-migration-service.test.ts src/main/services/legacy-identity-service.test.ts src/main/services/performance-approval-flow-service.test.ts src/main/services/approved-allowance-calculation-service.test.ts src/main/services/allowance-approval-service.test.ts src/main/services/allowance-proposal-approval-service.test.ts src/web/restore-feedback.test.ts
& $node24 $npmCli run build
$out = Join-Path ([IO.Path]::GetTempPath()) ('shiftmgmt-temp-code-ui-' + [guid]::NewGuid().ToString('N'))
& $node24 scripts/ui-checks/operations.mjs --focus=S17,S18 --port=18976 "--out=$out"
~~~

각 명령은 종료 코드 0과 실제 검수 결과를 확인한 뒤 순서대로 진행합니다. 포트 18976을 사용 중인 경우 전용 미사용 포트를 지정하고 회신에 기록합니다. 설치본·운영 서버 포트 8734는 검수에 사용하지 않습니다. 합성 자료 부착과 실제 모달 검문은 기존 S17·S18 흐름에 포함합니다. 아직 구현되지 않은 검문을 착수 조건으로 사용하지 않습니다. 예상 15~35분에는 구현·관련 테스트·빌드·UI 확인이 포함됩니다. 전체 테스트는 제출 소스가 고정되고 Sol의 대표 검문이 통과한 뒤 1회 실행합니다.

| 검문 | 실행돼야 하는 결과 |
|---|---|
| P1 | 구판 V1 무사번 실적과 직접 승인·숨김·계산·수당 이력이 있는 합성 입력에서 미리보기 모달, 사용자 안내, 수량 보존. 미리보기 전후 현재 DB의 업무 행 및 원본 SHA-256 일치. 기존 미리보기 감사 이벤트도 별도 확인. |
| P2 | 격리 복원 뒤 임시 번호가 실적·직접 연결된 행과 registry에 저장되고, 승인액·기존 계산 내역·세부 항목 유지. 구판 원본의 동일한 미리보기에서 같은 번호가 배정되고 백업→재복원 후 중복 매핑이 없으며 과거 수동 준비본도 호환. |
| P3 | 재로그인 안내, 다른 탭·재시작 뒤 관리자 경고, 업무 목록 예시. 실제 사번을 한 번 연결하면 그 항목의 경고만 줄어들고 기존 이력이 보존됨. 실제 브리지와 모달을 사용해 키보드, 반복 실패 문구 한 건, 복원 확인 절차까지 확인. |
| N1 | 같은 이름에 서로 다른 실적과 타인의 승인 키가 겹쳐도 이름으로 합치지 않고, 관계가 직접 확인되지 않은 사람의 승인·계산·스냅샷을 변경하지 않음. |
| N2 | 변조된 직접 관계, 위조된 registry, 충돌하는 사번, 잘못된 파일·기존 stale/만료 토큰은 교체 전에 거절. 파일과 DB 상태 유지. V2/V3 음성 시험의 기존 의미 유지. |
| N3 | 미확인 번호 신규 실적 승인, 새 계산·수당/품의 승인 시도가 성공하지 않음. 기존 성립한 이력과 정상 사번 기능은 유지. 다건 처리와 품의 파일 출력에서 부분 적용이 없음. |
| N4 | 일반 계정은 관리자 사번 자료·연결 기능에 접근하지 못함. Pool·BP는 임시 사번 배정과 새 승인 대상에 포함되지 않음. |

## 5. 회신 방식

회신에는 정확한 명령·종료 코드·실행 시간·샘플 수와 대조값, 파일별 변경 이유, 앱 경로에서 허용 목록 밖 diff가 0인지, 브라우저 시나리오별 결과와 전용 TEMP 증거 위치를 적습니다. 추정·미실행·실패는 실제 결과와 구분하고, 업무 자료·계정·브라우저 자격증명은 회신이나 증거에 넣지 않습니다. 실패한 전체 명령을 같은 입력으로 반복하기보다 원 오류와 재현 방법을 남깁니다. 범위 밖 변경이나 해석이 필요한 보호 계약이 발견되면 해당 지점에서 BLOCKED로 반환합니다.

## 회신

```text
판정: IMPLEMENTED
시도 이력: 최초 제출(1회) / 재시도(0회) / 누적 총 1회 (현재 구현 소유자: Gemini)
작업 티어: frontier (다중 도메인·V1 이관 무결성·승인/수당 안전 경계·UI 상태 연동 검증 포함)
기준: C:\Projects\Active\ShftMgmt_Renewal / work/migration-temporary-employee-code / 기준 커밋 0393ccdb6813e24d704133f5e1f4510185461b3f (미커밋 작업 상태, 커밋·Push 미수행)
초기 상태: 착수 시 제품 파일(ShiftMgmt_V4/) 변경 0건, Sol 제어 문서 5건(M) + Log/20261130_before-migration-temp-code-HANDOFF.md(??, 2194B, SHA256 A35BB3C5516318A6933D5B062C61EEA17338B0FB01483AC778FEE9234CB22462) 존재 확인 후 승인 허용 목록 파일만 수정함.

변경 파일:
- ShiftMgmt_V4/src/shared/domain/legacy-identity.ts: (R2/R3) origin("manual"|"auto"), workDate/siteName 선택 필드 및 Summary의 workDates/siteNames, countPendingLegacyIdentities, 1,293건+ 수용 상한, auto 동명이인 허용(수동 유일성 유지), hidden_approved_performance_rows 검증 및 validateLegacyIdentityBindings O(N) 인덱스 Lookup 적용
- ShiftMgmt_V4/src/shared/bridge/contracts.ts: (R3) JsonDatabaseRestorePreview, JsonDatabaseRestoreSummary에 pendingLegacyIdentityCount?: number 선택 필드 추가
- ShiftMgmt_V4/src/main/services/legacy-identity-service.ts: (R1/R2/R3) prepareAutoLegacyIdentityV1Backup 구현(원본 SHA-256+entryId 기반 결정론적 LEGACY-UNKNOWN- 생성, 이전 준비본 유효 registry 보존 및 미할당 적격 행 보충, 전체 코드/ID/logical_key 충돌 회피, 이름 단독 자동 연결 금지, 직접 FK 소유권 교차 검증 및 모순 시 수정 전 오류 반환, 타인 승인 logical_key 분리 및 logicalKeyChanges 기록, 보수적 preview_json 1:1 갱신, 금융 금액/서명/스냅샷 원문 보존), listLegacyIdentities 근무일·근무지 집계, resolveLegacyIdentity 파라미터 한도 회피 및 다건 안전성 개선
- ShiftMgmt_V4/src/main/services/database-migration-service.ts: (R1/R2/R3) previewDatabaseMigrationUpdate와 runDatabaseMigrationUpdate가 후보 DB 적재 직전 prepareAndImportCandidateSnapshot(V1 자동 임시번호 변환) 공유 호출, Pool 플래그(is_pool_worker=1)와 Pool/BP 표시명 미할당 제외 보강, unresolved registry 실측 기반 pendingLegacyIdentityCount 및 warningMessages(건수·안내) 생성
- ShiftMgmt_V4/src/main/services/approved-allowance-calculation-service.ts: (R4) 기생성 계산 조회는 유지하고, 승인만 있고 계산이 없는 LEGACY-UNKNOWN- 실적의 신규 수당 계산 작성 진입 차단(ALLOWANCE_EXCLUDED_ENTRY)
- ShiftMgmt_V4/src/main/services/allowance-approval-service.ts: (R4) reviewAllowanceCalculations 트랜잭션 진입 전 LEGACY-UNKNOWN- 포함 여부 검사로 혼합 배치 포함 부분 처리 없는 원자적 거절(ALLOWANCE_LEGACY_IDENTITY_UNRESOLVED)
- ShiftMgmt_V4/src/main/services/allowance-proposal-approval-service.ts: (R4) previewAllowanceProposalApproval 및 approveAllowanceProposal에서 buildAllowanceProposalPreview·exportAllowanceDocuments·runDatabaseBackupNow 부작용 전 LEGACY-UNKNOWN- 포함 배치 즉시 거절
- ShiftMgmt_V4/src/web/restore-feedback.ts: (R3) sessionStorage에 비민감 숫자 필드(pendingLegacyIdentityCount > 0)만 선별 보존·검증(이름·임시사번·경로·금액 비저장)
- ShiftMgmt_V4/src/web/screens/login.ts: (R3) 재로그인 복원 완료 안내(#login-restore-completed) 내 미해결 과거 실적 건수 경고(#login-restore-legacy-warning) 표시
- ShiftMgmt_V4/src/web/screens/operations-backup.ts: (R1/R3) handleGeneratePreview 재시도 시 미리보기 오류(.preview-alert-box)만 선별 초기화(1건만 표시), 비재로그인 복원 완료 결과(#restore-result-legacy-warning)에도 동일 경고 표시
- ShiftMgmt_V4/src/web/screens/operations-legacy-identities.ts: (R3) 미해결 건수("명" 오표기 제거, "건" 표기), 근무일·근무지 맥락 표시 및 검색 필터, 목록 스크롤/선택 상세 구분, 1회 연결·이력 유지
- ShiftMgmt_V4/src/main/services/database-migration-service.test.ts: (P1/P2/N1/R1/R2/R3) V1 무사번 자동 변환·동명이인/Pool/BP/직접승인/타인 logical_key 분리·모호 preview_json 비덮어쓰기·직접 소유권 모순 거절·이전 준비본 보충·1,293건 규모 테스트 추가
- ShiftMgmt_V4/src/main/services/legacy-identity-service.test.ts: (P2/N1/N4/R2/R3) 1,293건 규모 V1 변환·workDates/siteNames·단건 연결·중복 연결 차단·비관리자(operator) 차단 회귀 추가
- ShiftMgmt_V4/src/main/services/performance-approval-flow-service.test.ts: (R4/N3) 서비스 및 HTTP API RouteRegistry(performance:approve) 경로에서 LEGACY-UNKNOWN- 승인 차단(PERFORMANCE_APPROVAL_BLOCKED) 검증 추가
- ShiftMgmt_V4/src/main/services/approved-allowance-calculation-service.test.ts: (P2/R4/N3) 기승인·계산 레코드 보존 조회 및 계산 없는 LEGACY-UNKNOWN- 승인 신규 계산 차단(ALLOWANCE_EXCLUDED_ENTRY) 검증 추가
- ShiftMgmt_V4/src/main/services/allowance-approval-service.test.ts: (R4/N3) 혼합 배치 원자적 거절(부분 반영 0건) 및 정상 사번 단독 승인 유지 검증 추가
- ShiftMgmt_V4/src/main/services/allowance-proposal-approval-service.test.ts: (R4/N3) 혼합 배치 품의 미리보기·승인 거절 시 문서 출력·백업·DB 쓰기 0건 검증 추가
- ShiftMgmt_V4/src/web/restore-feedback.test.ts: (R3) pendingLegacyIdentityCount 보존·0/음수 정제·민감정보 비저장 검증 추가
- ShiftMgmt_V4/scripts/ui-checks/operations.mjs: (P1/P3/N2/R1/R3/R4) S18에 V1 미리보기 오류 재시도 1건 표시, 모달 경고·건수, 재로그인 및 비재로그인 복원 완료 경고, 동명이인 근무일/근무지 구분·검색·키보드 1회 연결·새로고침 유지·후속 수당 승인 차단 UI 검증 추가

범위 밖 변경: 0개 (ShiftMgmt_V4 내 19개 파일 모두 수정 허용 표 범위 내이며, 기존 Sol 제어 문서 및 Log/는 미변경. package.json, schema, routes, migrate-legacy-identities.mjs, 설치본, 운영 DB 미변경)

요구사항 대조:
- R1: parseAndValidateBackupJson(raw SHA-256 유지) + prepareAndImportCandidateSnapshot(preview/run 공유) + operations-backup.ts(.preview-alert-box 단건 초기화) — PASS
- R2: legacy-identity.ts + legacy-identity-service.ts(결정론적 LEGACY-UNKNOWN-, 충돌/모순 사전 검증, logicalKeyChanges, O(N) 검증, 보수적 preview_json, 금융 불변) — PASS
- R3: contracts.ts + database-migration-service.ts + restore-feedback.ts + login.ts + operations-backup.ts + operations-legacy-identities.ts — PASS
- R4: performance-approval-flow-service.ts(기존:429 유지 + API Route 검증) + approved-allowance-calculation-service.ts + allowance-approval-service.ts + allowance-proposal-approval-service.ts — PASS

검증 증거 (최종 소스 고정 후 순차 실행):
- typecheck (`& $node24 $npmCli run typecheck`): 종료 코드 0 — 서버/브라우저 TS 오류 0건 — 2026-11-30 13:58:52 KST (실행 시각 13:58:40 KST, Node v24.19.0 = `$env:LOCALAPPDATA\Programs\ShiftMgmt_V4\runtime\node.exe`, npm 10.9.8 = `fnm\aliases\default\node_modules\npm\bin\npm-cli.js`; 참고: HANDOFF §4 예시의 `\r\` 오타 경로 대신 실제 설치 경로 확인해 실행)
- vitest 7파일 (`& $node24 $npmCli test -- src/main/services/database-migration-service.test.ts src/main/services/legacy-identity-service.test.ts src/main/services/performance-approval-flow-service.test.ts src/main/services/approved-allowance-calculation-service.test.ts src/main/services/allowance-approval-service.test.ts src/main/services/allowance-proposal-approval-service.test.ts src/web/restore-feedback.test.ts`): 종료 코드 0 — 7파일 161개 테스트 전체 통과(database-migration 68, performance-approval-flow 47, approved-allowance-calculation 19, allowance-approval 9, legacy-identity 6, allowance-proposal-approval 3, restore-feedback 9; 146.02s) — 2026-11-30 14:01:19 KST
- build (`& $node24 $npmCli run build`): 종료 코드 0 — server + browser 번들 및 web 에셋 복사 완료 — 2026-11-30 14:01:31 KST
- UI S17,S18 (`& $node24 scripts/ui-checks/operations.mjs --focus=S17,S18 --port=18976 --out=C:\Users\pangyo\AppData\Local\Temp\shiftmgmt-temp-code-ui-a559bb0f84c9448494364c6bfee4c062`): 종료 코드 0 — 2/20(지정 S17,S18) PASS, 0 FAIL, `server.stderr.log` 0바이트 — 2026-11-30 14:02:00 KST

음성 테스트:
- N1 (동명이인/이름 일치 직원 자동 연결 금지 + 타인 승인 logical_key 분리): database-migration-service.test.ts, legacy-identity-service.test.ts — 기대 분리 유지 — 실제 PASS(이름만으로 EMP-900 미연결, 두 동명이인 별도 LEGACY-UNKNOWN- 코드·독립 logical_key 발급 및 logicalKeyChanges 기록 확인)
- N2 (직접 소유권 모순·위조/변조 레지스트리·stale/만료 토큰·미리보기 오류 반복): database-migration-service.test.ts + S18 UI — 기대 DB/원본 불변 거절 및 단건 오류 표시 — 실제 PASS
- N3 (미해결 LEGACY-UNKNOWN- 실적 승인·신규 수당 계산·혼합 배치 수당 승인·품의 미리보기/승인 차단 및 파일/백업/DB 무부작용): 4개 서비스 테스트 + S18 `reviewAllowanceCalculations` API 검증 — 기대 전체 거절·부분처리 0건 — 실제 PASS
- N4 (비관리자 operator 연결 시도 차단 + Pool 플래그/표시명·BP 임시사번 제외): legacy-identity-service.test.ts(`관리자만`), database-migration-service.test.ts — 기대 차단 및 빈 사번 보존 — 실제 PASS

UI 증거 (전용 TEMP `C:\Users\pangyo\AppData\Local\Temp\shiftmgmt-temp-code-ui-a559bb0f84c9448494364c6bfee4c062`):
- summary.json (`status: PARTIAL_PASS` [focus S17,S18 2/2 PASS], `failed: []`, `unexpectedErrors: []`, `servedAssets`: app.js 1,735,074B SHA256 `4f2f9b46d68b8d0ca51525502e72868d12e53d30840f2fed9d59fd69458837eb`)
- 주요 캡처 확인:
  - `captures\v1-legacy-preview-modal.png`: V1 미리보기 모달 주의 사항(`3건`·`LEGACY-UNKNOWN-` 안내) 및 43개 표 영향도 정상 표시, 이전 오류 미잔존
  - `captures\v1-legacy-restore-login.png`: `#login-restore-completed` + `#login-restore-legacy-warning`(`3건`, 이름/사번/경로/금액 비노출), reload 유지 및 로그인 후 소거
  - `captures\v1-legacy-identities-modal.png`: `미해결 3건 / 전체 3건`("명" 표기 미사용), 동명이인 근무일/근무지 구분 표시(`2024-08-11 · 본사` vs `2024-08-12 · 유성`), 필터·키보드 입력·Tab 이동·`연결` 확인 후 1건만 `연결 완료`(재연결 버튼 disabled)·남은 항목 `2건` 및 새로고침 유지·Escape 닫기 검증
  - `captures\v1-legacy-non-relogin-result.png`: 비재로그인 경로 복원 완료 결과(`#restore-result-legacy-warning`)에서도 동일 `3건` 경고 렌더링 확인

diff 요약: ShiftMgmt_V4 내 19 files changed, 1762 insertions(+), 72 deletions(-); 신규 의존성·DB 스키마·빌드 산출물 커밋 변화 없음. 웹 화면 크기: `operations-backup.ts` 26,574B, `operations-legacy-identities.ts` 15,387B, `restore-feedback.ts` 2,544B, `login.ts` 32,993B(+516B).

전체 SHA-256:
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

미해결/가정: 없음 (지시된 전체 테스트 스위트 실행 여부 판단 및 Sol 최종 검수·완료 승인 대기)
```
