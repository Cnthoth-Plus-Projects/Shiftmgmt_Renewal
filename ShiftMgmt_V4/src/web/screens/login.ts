import { appendDevelopmentLoginBanner } from "./development-login";
import { createThemeControl } from "../theme-controls";
import type { AuthSession } from "../../shared/domain/model";
import { getPasswordPolicyChecks, isStrongPasswordSatisfied } from "../../shared/config/auth-password-policy";
import { APP_LOGO_ALT_TEXT } from "../../shared/config/app-brand";
import { getRestoreCompletion, subscribeRestoreCompletion, type RestoreCompletionNotice } from "../restore-feedback";

export type LoginViewMode = "L1" | "L2" | "L3" | "L4" | "L5";
export type PostChangeState = "idle" | "checking" | "limited" | "loginChosen" | "accepted";

export interface LoginScreenOptions {
  container: HTMLElement;
  initialMode?: LoginViewMode;
  initialSession?: AuthSession | null;
  onLoginSuccess: (session: AuthSession) => void;
}

export class LoginScreen {
  private destroyThemeControl?: () => void;
  private unsubscribeRestoreCompletion?: () => void;
  private container: HTMLElement;
  private mode: LoginViewMode = "L1";
  private currentSession: AuthSession | null = null;
  private onLoginSuccess: (session: AuthSession) => void;
  private appVersion: string | null = null;
  private installLabel = "";

  private installNotice(health: import("../../shared/bridge/contracts").AppHealth): string {
    const info = health.installation;
    if (!info) return "";
    const build = info.build ? " · 빌드 " + this.escape(info.build) : "";
    if (info.channel === "test") return '<p class="login-channel is-test">시험판 · 연습 자료만 사용합니다.' + build + '</p>';
    const reminder = info.hasTestShortcut ? '<p class="login-channel is-test">바탕화면에 시험판이 남아 있습니다. 실제 업무에는 ‘교대근무관리 시스템’을 사용하고 이전 테스트 바로가기는 치워 주세요.</p>' : "";
    return '<p class="login-channel">정식판' + build + '</p>' + reminder;
  }
  private isSubmitting = false;

  private lastErrorMessage = "";
  private recoveryConfigured = false;

  private tempPasswordNotice: string | null = null;

  private passwordChangedNotice: string | null = null;

  private postChangeState: PostChangeState = "idle";
  private postChangeErrorMessage = "";
  private postChangeGeneration = 0;
  private isCheckingPostChangeSession = false;

  constructor(options: LoginScreenOptions) {
    this.container = options.container;
    this.mode = options.initialMode ?? "L1";
    this.currentSession = options.initialSession ?? null;
    this.onLoginSuccess = options.onLoginSuccess;
  }

  public async init(): Promise<void> {
    const bridge = window.appBridge;
    if (bridge) {
      try {
        const [ver, health] = await Promise.all([bridge.getAppVersion(), bridge.getAppHealth?.().catch(() => null)]);
        this.installLabel = health?.ok ? this.installNotice(health.data) : "";
        if (ver) {
          this.appVersion = ver;
        } else {
          this.appVersion = null;
        }
      } catch {
        this.appVersion = null;
      }

      try {
        const rec = await bridge.getAccountRecoveryAvailability();
        if (rec.ok && rec.data) {
          this.recoveryConfigured = rec.data.configured;
        }
      } catch {
        // Recovery remains unavailable when the optional lookup fails.
      }
    }

    this.render();
  }

  public setMode(mode: LoginViewMode, session?: AuthSession | null, message?: string): void {
    this.mode = mode;
    this.isSubmitting = false;
    if (session !== undefined) {
      this.currentSession = session;
    }
    this.lastErrorMessage = message ?? "";
    if (mode !== "L4") {
      this.postChangeGeneration++;
      if (this.postChangeState === "checking") {
        this.postChangeState = "loginChosen";
      }
      this.isCheckingPostChangeSession = false;
    } else {
      if (this.postChangeState !== "limited" && this.postChangeState !== "checking") {
        this.postChangeState = "idle";
      }
    }
    this.render();
  }

  private render(): void {
    this.destroyThemeControl?.();
    this.unsubscribeRestoreCompletion?.();
    this.container.innerHTML = "";

    const wrapper = document.createElement("div");
    wrapper.className = "login-container";

    const card = document.createElement("div");
    card.className = "login-card";

    const logo = document.createElement("img");
    logo.className = "login-company-logo";
    logo.src = "/web/assets/brand-logo-transparent.png";
    logo.alt = APP_LOGO_ALT_TEXT;
    logo.width = 256;
    logo.height = 64;
    card.appendChild(logo);

    const restoreSlot = document.createElement("div");
    restoreSlot.className = "login-restore-slot";
    restoreSlot.setAttribute("role", "status");
    restoreSlot.setAttribute("aria-live", "polite");
    card.appendChild(restoreSlot);

    switch (this.mode) {
      case "L1":
      case "L2":
        this.renderL1OrL2(card, restoreSlot);
        break;
      case "L3":
        this.renderL3(card);
        break;
      case "L4":
        this.renderL4(card);
        break;
      case "L5":
        this.renderL5(card);
        break;
    }

    const theme = createThemeControl("login");
    this.destroyThemeControl = theme.destroy;
    wrapper.appendChild(theme.element);
    wrapper.appendChild(card);
    this.container.appendChild(wrapper);

    const showRestoreCompletion = (notice: RestoreCompletionNotice) => {
      this.renderRestoreCompletion(restoreSlot, notice);
    };
    const restored = getRestoreCompletion();
    if (restored) showRestoreCompletion(restored);
    this.unsubscribeRestoreCompletion = subscribeRestoreCompletion(showRestoreCompletion);
  }

  public destroy(): void {
    this.destroyThemeControl?.();
    this.destroyThemeControl = undefined;
    this.unsubscribeRestoreCompletion?.();
    this.unsubscribeRestoreCompletion = undefined;
  }

  private renderRestoreCompletion(slot: HTMLElement, restored: RestoreCompletionNotice): void {
    const notice = document.createElement("section");
    notice.id = "login-restore-completed";
    notice.className = "login-restore-completed";
    const title = document.createElement("strong");
    title.textContent = "데이터베이스 복원이 완료되었습니다.";
    const message = document.createElement("p");
    message.textContent = `${restored.tableCount}개 테이블을 복원했습니다. 기본 admin으로 로그인할 때는 이 PC에서 쓰던 비밀번호를 입력하세요. 다른 계정은 백업에 저장된 정보로 로그인합니다.`;
    notice.append(title, message);

    const pendingCount = restored.pendingLegacyIdentityCount ?? 0;
    if (pendingCount > 0) {
      const legacyWarning = document.createElement("p");
      legacyWarning.id = "login-restore-legacy-warning";
      legacyWarning.textContent = `사번이 비어 있던 과거 실적 ${pendingCount.toLocaleString("ko-KR")}건은 임시 사번으로 보관했습니다. 로그인 후 ‘실적 관리’에서 근무월을 선택하고 ‘조회’를 누르세요.`;
      const legacyPath = document.createElement("p");
      legacyPath.textContent = "처음 부여된 번호를 보거나 바꾸려면 ‘운영 관리 → 설정 → 백업·복원 → 임시 사번 확인·수정’을 여세요.";
      notice.append(legacyWarning, legacyPath);
    }

    const footerRecovery = slot.parentElement?.querySelector(".login-footer-help .login-recovery-link");
    const restoreRecoveryFocus = footerRecovery === document.activeElement;
    if (this.recoveryConfigured && (this.mode === "L1" || this.mode === "L2")) {
      const help = document.createElement("p");
      help.textContent = "기본 admin의 비밀번호가 기억나지 않으면, 이 PC의 계정복구키를 준비한 뒤 ‘관리자 계정 복구’를 선택하세요.";
      const recovery = document.createElement("button");
      recovery.type = "button";
      recovery.className = "login-recovery-link";
      recovery.textContent = "관리자 계정 복구";
      recovery.addEventListener("click", () => {
        this.setMode("L5");
        this.container.querySelector<HTMLInputElement>("#l5-key")?.focus();
      });
      footerRecovery?.remove();
      notice.append(help, recovery);
    }
    slot.replaceChildren(notice);
    if (restoreRecoveryFocus) notice.querySelector("button")?.focus();
  }

  /** L1 (초기 폼) 및 L2 (인증 실패) 렌더링 */
  private renderL1OrL2(card: HTMLElement, restoreSlot: HTMLElement): void {
    const header = document.createElement("div");
    header.className = "login-header";
    header.innerHTML = `
      <h1 class="login-title">
        <span>교대근무관리 시스템</span>
        ${this.appVersion ? `<span class="login-version">v${this.escape(this.appVersion)}</span>` : ""}
      </h1>
      ${this.installLabel}
      <p class="login-subtitle">업무를 시작하려면 로그인해 주세요</p>
    `;
    card.insertBefore(header, restoreSlot);

    if (this.mode === "L2") {
      const banner = document.createElement("div");
      banner.className = "error-banner";
      banner.setAttribute("role", "alert");
      banner.innerHTML = `
        <span class="material-symbols-outlined" aria-hidden="true">error</span>
        <span>${this.escape(this.lastErrorMessage || "로그인 ID 또는 비밀번호가 올바르지 않습니다.")}</span>
      `;
      card.appendChild(banner);
    }

    if (this.tempPasswordNotice) {
      const notice = document.createElement("div");
      notice.className = "temp-password-box";
      notice.innerHTML = `
        <div class="temp-password-header">계정 복구 완료 (임시 비밀번호 발급됨)</div>
        <div class="temp-password-sub">로그인 후 반드시 비밀번호를 변경해 주세요.</div>
        <div class="temp-password-value">${this.escape(this.tempPasswordNotice)}</div>
      `;
      card.appendChild(notice);
      this.tempPasswordNotice = null; // 1회 노출 후 정리
    }

    if (this.passwordChangedNotice) {
      const banner = document.createElement("div");
      banner.className = "password-changed-banner";
      banner.setAttribute("role", "status");
      banner.innerHTML = `
        <span class="material-symbols-outlined" aria-hidden="true">check_circle</span>
        <span>${this.escape(this.passwordChangedNotice)}</span>
      `;
      card.appendChild(banner);
      this.passwordChangedNotice = null; // 1회 노출 후 정리
    }

    const form = document.createElement("form");
    form.className = "login-form";

    const idGroup = document.createElement("div");
    idGroup.className = "form-group";
    idGroup.innerHTML = `
      <label class="form-label" for="login-id">로그인 ID</label>
      <input type="text" class="form-input ${this.mode === "L2" ? "error" : ""}" id="login-id" name="loginId" placeholder="로그인 ID를 입력하세요" autocomplete="username" required>
    `;
    form.appendChild(idGroup);

    const pwGroup = document.createElement("div");
    pwGroup.className = "form-group";
    pwGroup.innerHTML = `
      <label class="form-label" for="login-password">비밀번호</label>
      <div class="input-with-eye">
        <input type="password" class="form-input ${this.mode === "L2" ? "error" : ""}" id="login-password" name="password" placeholder="비밀번호를 입력하세요" autocomplete="current-password" required>
        <button type="button" class="btn-eye-toggle" aria-label="비밀번호 표시"><span class="material-symbols-outlined">visibility</span></button>
      </div>
    `;
    form.appendChild(pwGroup);

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "btn-primary login-submit-btn";
    submitBtn.textContent = "로그인";
    form.appendChild(submitBtn);

    appendDevelopmentLoginBanner(form,submitBtn);

    const eyeBtn = pwGroup.querySelector(".btn-eye-toggle") as HTMLButtonElement;
    const pwInput = pwGroup.querySelector("#login-password") as HTMLInputElement;
    eyeBtn.addEventListener("click", () => {
      const isPassword = pwInput.type === "password";
      pwInput.type = isPassword ? "text" : "password";
      eyeBtn.setAttribute("aria-label", isPassword ? "비밀번호 숨기기" : "비밀번호 표시");
      const icon = eyeBtn.querySelector(".material-symbols-outlined");
      if (icon) {
        icon.textContent = isPassword ? "visibility_off" : "visibility";
      }
    });

    const footerHelp = document.createElement("div");
    footerHelp.className = "login-footer-help";
    footerHelp.innerHTML = "비밀번호를 잊은 경우 관리자에게 문의하세요.";

    if (this.recoveryConfigured && !getRestoreCompletion()) {
      const recoveryBtn = document.createElement("button");
      recoveryBtn.type = "button";
      recoveryBtn.className = "login-recovery-link";
      recoveryBtn.textContent = "[관리자 복구]";
      recoveryBtn.addEventListener("click", () => {
        this.setMode("L5");
      });
      footerHelp.appendChild(document.createTextNode(" "));
      footerHelp.appendChild(recoveryBtn);
    }
    form.appendChild(footerHelp);

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (this.isSubmitting) return;

      const bridge = window.appBridge;
      if (!bridge) {
        this.setMode("L2", null, "서버 연결에 실패했습니다. 다시 시도해 주세요.");
        return;
      }

      const idInput = form.querySelector("#login-id") as HTMLInputElement;
      const loginId = idInput.value.trim();
      const password = pwInput.value;

      if (!loginId || !password) {
        return;
      }

      this.isSubmitting = true;
      submitBtn.disabled = true;

      try {
        const result = await bridge.signIn({ loginId, password });
        if (result.ok && result.data) {
          if (result.data.passwordChangeRequired) {
            this.setMode("L4", result.data);
          } else {
            this.onLoginSuccess(result.data);
          }
        } else if (!result.ok) {
          if (result.errorCode === "AUTH_ACCOUNT_LOCKED") {
            this.setMode("L3", null, result.message);
          } else {
            this.setMode("L2", null, result.message || "로그인 ID 또는 비밀번호가 올바르지 않습니다.");
          }
        }
      } catch (_err) {
        this.setMode("L2", null, "서버 연결에 실패했습니다. 다시 시도해 주세요.");
      } finally {
        this.isSubmitting = false;
        submitBtn.disabled = false;
      }
    });

    card.appendChild(form);
  }

  /** L3 (계정 잠김) 렌더링 */
  private renderL3(card: HTMLElement): void {
    const body = document.createElement("div");
    body.className = "lock-card-body";

    body.innerHTML = `
      <div class="lock-icon-wrapper">
        <span class="material-symbols-outlined" aria-hidden="true">lock</span>
      </div>
      <div>
        <h1 class="lock-title">계정이 잠겼습니다</h1>
        <div class="lock-desc">
          ${this.escape(this.lastErrorMessage || "비밀번호를 여러 번 잘못 입력해 계정이 잠겼습니다. 잠시 후에 다시 시도해 주세요.")}
        </div>
        <div class="lock-contact">
          즉시 해제가 필요하면 관리자에게 문의하세요.
        </div>
      </div>
    `;

    const actions = document.createElement("div");
    actions.className = "lock-actions";

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "btn-secondary w-full";
    backBtn.textContent = "로그인 화면으로 돌아가기";
    backBtn.addEventListener("click", () => {
      this.setMode("L1");
    });
    actions.appendChild(backBtn);

    if (this.recoveryConfigured) {
      const recGuide = document.createElement("div");
      recGuide.className = "lock-recovery-guide";
      recGuide.innerHTML = "관리자 계정이 잠긴 경우 계정복구키로 복구할 수 있습니다. ";
      const recLink = document.createElement("button");
      recLink.type = "button";
      recLink.className = "login-recovery-link";
      recLink.textContent = "[계정복구]";
      recLink.addEventListener("click", () => {
        this.setMode("L5");
      });
      recGuide.appendChild(recLink);
      actions.appendChild(recGuide);
    }

    body.appendChild(actions);
    card.appendChild(body);
  }

  /** L4 (비밀번호 변경) 렌더링 */
  private renderL4(card: HTMLElement): void {
    if (this.postChangeState === "checking" || this.postChangeState === "limited") {
      this.renderL4PostChangeVerification(card);
      return;
    }

    const header = document.createElement("div");
    header.className = "login-header";
    header.innerHTML = `
      <h1 class="login-title">
        <span>교대근무관리 시스템</span>
        ${this.appVersion ? `<span class="login-version">v${this.escape(this.appVersion)}</span>` : ""}
      </h1>
      ${this.installLabel}
      <p class="login-subtitle">비밀번호 변경이 필요합니다</p>
    `;
    card.appendChild(header);

    if (this.lastErrorMessage) {
      const banner = document.createElement("div");
      banner.className = "error-banner";
      banner.setAttribute("role", "alert");
      banner.innerHTML = `
        <span class="material-symbols-outlined" aria-hidden="true">error</span>
        <span>${this.escape(this.lastErrorMessage)}</span>
      `;
      card.appendChild(banner);
    }

    const form = document.createElement("form");
    form.className = "login-form";

    const curGroup = document.createElement("div");
    curGroup.className = "form-group";
    curGroup.innerHTML = `
      <label class="form-label" for="l4-current-pw">현재 비밀번호</label>
      <div class="input-with-eye">
        <input type="password" class="form-input" id="l4-current-pw" required autocomplete="current-password">
        <button type="button" class="btn-eye-toggle" aria-label="비밀번호 표시"><span class="material-symbols-outlined">visibility</span></button>
      </div>
    `;
    form.appendChild(curGroup);

    const newGroup = document.createElement("div");
    newGroup.className = "form-group";
    newGroup.innerHTML = `
      <label class="form-label" for="l4-new-pw">새 비밀번호</label>
      <div class="input-with-eye">
        <input type="password" class="form-input" id="l4-new-pw" required autocomplete="new-password">
        <button type="button" class="btn-eye-toggle" aria-label="비밀번호 표시"><span class="material-symbols-outlined">visibility</span></button>
      </div>
      <ul class="rule-list" id="l4-rule-list"></ul>
    `;
    form.appendChild(newGroup);

    const confGroup = document.createElement("div");
    confGroup.className = "form-group";
    confGroup.innerHTML = `
      <label class="form-label" for="l4-confirm-pw">새 비밀번호 확인</label>
      <div class="input-with-eye">
        <input type="password" class="form-input" id="l4-confirm-pw" required autocomplete="new-password">
        <button type="button" class="btn-eye-toggle" aria-label="비밀번호 표시"><span class="material-symbols-outlined">visibility</span></button>
      </div>
    `;
    form.appendChild(confGroup);

    const desc = document.createElement("div");
    desc.className = "disabled-desc";
    desc.id = "l4-rule-desc";
    desc.textContent = "모든 비밀번호 규칙을 충족해야 변경할 수 있습니다.";
    form.appendChild(desc);

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "btn-primary";
    submitBtn.id = "l4-btn-submit";
    submitBtn.setAttribute("aria-disabled", "true");
    submitBtn.setAttribute("aria-describedby", "l4-rule-desc");
    submitBtn.disabled = false;
    submitBtn.textContent = "비밀번호 변경";
    form.appendChild(submitBtn);

    form.querySelectorAll(".input-with-eye").forEach((wrapper) => {
      const input = wrapper.querySelector("input") as HTMLInputElement;
      const btn = wrapper.querySelector(".btn-eye-toggle") as HTMLButtonElement;
      btn.addEventListener("click", () => {
        const isPassword = input.type === "password";
        input.type = isPassword ? "text" : "password";
        btn.setAttribute("aria-label", isPassword ? "비밀번호 숨기기" : "비밀번호 표시");
        const icon = btn.querySelector(".material-symbols-outlined");
        if (icon) {
          icon.textContent = isPassword ? "visibility_off" : "visibility";
        }
      });
    });

    const newPwInput = newGroup.querySelector("#l4-new-pw") as HTMLInputElement;
    const confPwInput = confGroup.querySelector("#l4-confirm-pw") as HTMLInputElement;
    const curPwInput = curGroup.querySelector("#l4-current-pw") as HTMLInputElement;
    const ruleList = newGroup.querySelector("#l4-rule-list") as HTMLUListElement;

    let canSubmitChange = false;

    const validate = () => {
      const v = newPwInput.value;
      const c = confPwInput.value;
      const checks = getPasswordPolicyChecks(v);
      const isStrong = isStrongPasswordSatisfied(v);
      const isMatch = v.length > 0 && v === c;
      canSubmitChange = isStrong && isMatch;

      ruleList.innerHTML = "";
      for (const check of checks) {
        const li = document.createElement("li");
        li.className = `rule-item ${check.met ? "valid" : "invalid"}`;
        li.innerHTML = `
          <span class="material-symbols-outlined" aria-hidden="true">${check.met ? "check_circle" : "radio_button_unchecked"}</span>
          <span class="sr-only">${check.met ? "충족 — " : "미충족 — "}</span>
          ${this.escape(check.label)}
        `;
        ruleList.appendChild(li);
      }

      if (!isStrong) {
        desc.textContent = "모든 비밀번호 규칙을 충족해야 변경할 수 있습니다.";
        desc.classList.remove("policy-desc-hidden");
        if (!this.isSubmitting) {
          submitBtn.disabled = false;
        }
        submitBtn.setAttribute("aria-disabled", "true");
        submitBtn.setAttribute("aria-describedby", "l4-rule-desc");
      } else if (!isMatch) {
        desc.textContent = "새 비밀번호와 확인 입력이 일치하지 않습니다.";
        desc.classList.remove("policy-desc-hidden");
        if (!this.isSubmitting) {
          submitBtn.disabled = false;
        }
        submitBtn.setAttribute("aria-disabled", "true");
        submitBtn.setAttribute("aria-describedby", "l4-rule-desc");
      } else {
        desc.textContent = "";
        desc.classList.add("policy-desc-hidden");
        if (!this.isSubmitting) {
          submitBtn.disabled = false;
        }
        submitBtn.removeAttribute("aria-disabled");
        submitBtn.removeAttribute("aria-describedby");
      }
    };

    newPwInput.addEventListener("input", validate);
    confPwInput.addEventListener("input", validate);
    validate();

    submitBtn.addEventListener("click", (e) => {
      if (!canSubmitChange || this.isSubmitting || this.postChangeState !== "idle") {
        e.preventDefault();
      }
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (this.postChangeState !== "idle" || !canSubmitChange || this.isSubmitting) return;

      const bridge = window.appBridge;
      if (!bridge) {
        this.lastErrorMessage = "서버 연결에 실패했습니다.";
        this.render();
        return;
      }

      const currentPassword = curPwInput.value;
      const nextPassword = newPwInput.value;

      this.isSubmitting = true;
      submitBtn.disabled = true;
      submitBtn.setAttribute("aria-disabled", "true");

      curPwInput.value = "";
      newPwInput.value = "";
      confPwInput.value = "";

      try {
        const result = await bridge.changePassword({ currentPassword, nextPassword });
        this.isSubmitting = false;

        if (result.ok && result.data) {
          this.postChangeGeneration++;
          const currentGen = this.postChangeGeneration;
          this.postChangeState = "checking";
          this.lastErrorMessage = "";
          this.render();
          await this.verifyPostChangeSession(currentGen);
        } else if (!result.ok) {
          this.lastErrorMessage = result.message || "비밀번호 변경에 실패했습니다.";
          this.render();
        }
      } catch (_err) {
        this.isSubmitting = false;
        this.lastErrorMessage = "비밀번호 변경 요청 중 통신 오류가 발생했습니다.";
        this.render();
      }
    });

    card.appendChild(form);
  }

  /** L4 세션 확인 화면 렌더링 (R31-RACE-01~04, R31-R2-01~03) */
  private renderL4PostChangeVerification(card: HTMLElement): void {
    const isChecking = this.postChangeState === "checking";

    const container = document.createElement("div");
    container.className = "session-verify-container";

    const header = document.createElement("div");
    header.className = "session-verify-icon-box";
    header.innerHTML = `
      <div class="session-verify-icon-wrapper">
        <span class="material-symbols-outlined" aria-hidden="true">verified_user</span>
      </div>
      <h1 class="session-verify-title">비밀번호 변경 완료</h1>
    `;
    container.appendChild(header);

    if (!isChecking) {
      const banner = document.createElement("div");
      banner.className = "session-verify-banner";
      banner.setAttribute("role", "alert");
      banner.innerHTML = `
        <span class="material-symbols-outlined" aria-hidden="true">warning</span>
        <span>${this.escape(this.postChangeErrorMessage || "비밀번호는 정상적으로 변경되었으나 세션을 확인하지 못했습니다.")}</span>
      `;
      container.appendChild(banner);
    }

    const desc = document.createElement("p");
    if (isChecking) {
      desc.className = "session-verify-desc session-verify-checking";
      desc.textContent = "비밀번호가 정상적으로 변경되었습니다. 세션 확인 중…";
    } else {
      desc.className = "session-verify-desc";
      desc.textContent = "비밀번호는 서버에 이미 정상 반영되었습니다. 비밀번호를 다시 변경할 필요 없이 세션 상태를 다시 확인하거나 로그인 화면으로 이동해 주세요.";
    }
    container.appendChild(desc);

    const actions = document.createElement("div");
    actions.className = "session-verify-actions";

    if (!isChecking) {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn-primary";
      retryBtn.id = "btn-retry-session";
      retryBtn.textContent = "세션 다시 확인";
      retryBtn.addEventListener("click", async () => {
        if (this.isCheckingPostChangeSession) return;
        this.isCheckingPostChangeSession = true;
        retryBtn.disabled = true;
        retryBtn.textContent = "세션 확인 중…";
        this.postChangeGeneration++;
        const currentGen = this.postChangeGeneration;
        this.postChangeState = "checking";
        try {
          await this.verifyPostChangeSession(currentGen);
        } finally {
          if (this.postChangeGeneration === currentGen && this.mode === "L4") {
            this.isCheckingPostChangeSession = false;
            retryBtn.disabled = false;
            retryBtn.textContent = "세션 다시 확인";
          }
        }
      });
      actions.appendChild(retryBtn);
    }

    const loginBtn = document.createElement("button");
    loginBtn.type = "button";
    loginBtn.className = isChecking ? "btn-primary" : "btn-secondary";
    loginBtn.id = "btn-go-to-login";
    loginBtn.textContent = "로그인 화면으로 이동";
    loginBtn.addEventListener("click", () => {
      this.postChangeGeneration++;
      this.postChangeState = "loginChosen";
      this.isCheckingPostChangeSession = false;
      this.isSubmitting = false;
      this.passwordChangedNotice = "비밀번호가 정상적으로 변경되었습니다. 새 비밀번호로 다시 로그인해 주세요.";
      this.setMode("L1");
    });
    actions.appendChild(loginBtn);

    container.appendChild(actions);
    card.appendChild(container);
  }

  /** 비밀번호 변경 성공 후 세션 상태 재조회 (R31-RACE-01~03) */
  private async verifyPostChangeSession(gen: number): Promise<void> {
    this.isCheckingPostChangeSession = true;
    const bridge = window.appBridge;
    if (!bridge) {
      if (this.postChangeGeneration !== gen || this.postChangeState !== "checking" || this.mode !== "L4") {
        return;
      }
      this.postChangeState = "limited";
      this.postChangeErrorMessage = "서버 연결에 실패했습니다. 다시 시도해 주세요.";
      this.isCheckingPostChangeSession = false;
      this.render();
      return;
    }

    try {
      const sessionRes = await bridge.getSession();
      if (this.postChangeGeneration !== gen || this.postChangeState !== "checking" || this.mode !== "L4") {
        return;
      }

      if (sessionRes.ok && sessionRes.data && !sessionRes.data.passwordChangeRequired) {
        this.postChangeState = "accepted";
        this.isCheckingPostChangeSession = false;
        this.onLoginSuccess(sessionRes.data);
      } else if (sessionRes.ok && !sessionRes.data) {
        this.postChangeGeneration++;
        this.postChangeState = "loginChosen";
        this.isCheckingPostChangeSession = false;
        this.passwordChangedNotice = "비밀번호가 정상적으로 변경되었습니다. 새 비밀번호로 다시 로그인해 주세요.";
        this.setMode("L1");
      } else {
        this.postChangeState = "limited";
        this.isCheckingPostChangeSession = false;
        const msg = !sessionRes.ok ? sessionRes.message : "세션 확인 결과 비밀번호 변경이 아직 완료되지 않았습니다.";
        this.postChangeErrorMessage = msg || "비밀번호는 정상적으로 변경되었으나 세션을 확인하지 못했습니다.";
        this.render();
      }
    } catch (_err) {
      if (this.postChangeGeneration !== gen || this.postChangeState !== "checking" || this.mode !== "L4") {
        return;
      }
      this.postChangeState = "limited";
      this.isCheckingPostChangeSession = false;
      this.postChangeErrorMessage = "세션 확인 중 통신 오류가 발생했습니다. 다시 시도해 주세요.";
      this.render();
    } finally {
      if (this.postChangeGeneration === gen) {
        this.isCheckingPostChangeSession = false;
      }
    }
  }

  /** L5 (관리자 복구키) 렌더링 */
  private renderL5(card: HTMLElement): void {
    const header = document.createElement("div");
    header.className = "login-header";
    header.innerHTML = `
      <div class="recovery-header-icon-box">
        <div class="recovery-icon-wrapper">
          <span class="material-symbols-outlined" aria-hidden="true">key</span>
        </div>
        <h1 class="login-title recovery-title">관리자 복구키 입력</h1>
        <p class="login-subtitle">복구키는 시스템 설치 시 발급되며, 관리자만 보관하고 있습니다.</p>
      </div>
    `;
    card.appendChild(header);
    if (getRestoreCompletion()) {
      const recoveryHelp = document.createElement("p");
      recoveryHelp.className = "login-subtitle";
      recoveryHelp.textContent = "이 PC에서 발급한 계정복구키를 입력하고 ‘확인’을 누르세요. 성공하면 로그인 화면에 임시 비밀번호가 표시됩니다.";
      card.appendChild(recoveryHelp);
    }

    if (this.lastErrorMessage) {
      const banner = document.createElement("div");
      banner.className = "error-banner";
      banner.setAttribute("role", "alert");
      banner.innerHTML = `
        <span class="material-symbols-outlined" aria-hidden="true">error</span>
        <span>${this.escape(this.lastErrorMessage)}</span>
      `;
      card.appendChild(banner);
    }

    const form = document.createElement("form");
    form.className = "login-form";

    const keyGroup = document.createElement("div");
    keyGroup.className = "form-group";
    keyGroup.innerHTML = `
      <label class="form-label" for="l5-key">계정복구키</label>
      <div class="input-with-eye">
        <input type="password" class="form-input" id="l5-key" placeholder="계정복구키를 입력하세요" required>
        <button type="button" class="btn-eye-toggle" aria-label="복구키 표시"><span class="material-symbols-outlined">visibility</span></button>
      </div>
    `;
    form.appendChild(keyGroup);

    const keyInput = keyGroup.querySelector("#l5-key") as HTMLInputElement;
    const eyeBtn = keyGroup.querySelector(".btn-eye-toggle") as HTMLButtonElement;
    eyeBtn.addEventListener("click", () => {
      const isPassword = keyInput.type === "password";
      keyInput.type = isPassword ? "text" : "password";
      eyeBtn.setAttribute("aria-label", isPassword ? "복구키 숨기기" : "복구키 표시");
      const icon = eyeBtn.querySelector(".material-symbols-outlined");
      if (icon) {
        icon.textContent = isPassword ? "visibility_off" : "visibility";
      }
    });

    const btnGroup = document.createElement("div");
    btnGroup.className = "recovery-btn-group";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn-secondary";
    cancelBtn.textContent = "취소";
    cancelBtn.addEventListener("click", () => {
      this.lastErrorMessage = "";
      this.setMode("L1");
    });
    btnGroup.appendChild(cancelBtn);

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "btn-primary";
    submitBtn.textContent = "확인";
    btnGroup.appendChild(submitBtn);

    form.appendChild(btnGroup);

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const bridge = window.appBridge;
      if (!bridge) {
        this.lastErrorMessage = "서버 연결에 실패했습니다.";
        this.render();
        return;
      }

      const recoveryKey = keyInput.value.trim();
      if (!recoveryKey || this.isSubmitting) return;

      this.isSubmitting = true;
      submitBtn.disabled = true;

      try {
        const result = await bridge.recoverAdminAccount({ recoveryKey });
        if (result.ok && result.data) {
          this.tempPasswordNotice = result.data.temporaryPassword;
          this.lastErrorMessage = "";
          this.setMode("L1");
        } else if (!result.ok) {
          this.lastErrorMessage = result.message || "계정 복구에 실패했습니다.";
          this.render();
        }
      } catch (_err) {
        this.lastErrorMessage = "복구 요청 중 통신 오류가 발생했습니다.";
        this.render();
      } finally {
        this.isSubmitting = false;
        submitBtn.disabled = false;
      }
    });

    card.appendChild(form);
  }

  private escape(str: string): string {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }
}
