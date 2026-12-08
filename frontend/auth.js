window.createCloudPulseAuth = function createCloudPulseAuth(settings, { navigate, onAuthenticated }) {
  const element = id => document.getElementById(id);
  const form = element("auth-form");
  const submit = element("auth-submit");
  const errorMessage = element("auth-error");
  const fieldsets = ["auth-sign-in", "auth-forgot", "auth-code", "auth-new-password"];
  const screens = {
    "sign-in": ["Sign in", "Use your CloudPulse administrator account.", "Sign in", ["auth-sign-in"]],
    "change-password": ["Create a new password", "Replace your temporary password to continue.", "Save password and sign in", ["auth-new-password"]],
    "forgot-password": ["Reset your password", "We’ll send a verification code if your account can receive one.", "Send verification code", ["auth-forgot"]],
    "reset-password": ["Choose a new password", "Enter the code sent to the email address you provided.", "Reset password", ["auth-code", "auth-new-password"]],
  };
  const errors = {
    NotAuthorizedException: "Check your sign-in details. If your temporary password expired, contact your administrator.",
    UserNotFoundException: "Check your sign-in details and try again.",
    InvalidPasswordException: "Choose a password that meets the requirements above.",
    CodeMismatchException: "That verification code didn’t match. Check the code and try again.",
    ExpiredCodeException: "That code expired. Request a new one.",
    LimitExceededException: "Too many attempts. Wait a few minutes and try again.",
    TooManyRequestsException: "Too many attempts. Wait a few minutes and try again.",
    UserNotConfirmedException: "Your account needs to be confirmed. Contact your administrator.",
    PasswordResetRequiredException: "Reset your password using the link below.",
    ResourceNotFoundException: "The configured Cognito user pool or app client could not be found.",
    InvalidParameterException: "Cognito rejected this request. If it keeps happening, ask your administrator to check the app client settings or your recovery options.",
    CodeDeliveryFailureException: "Cognito couldn’t send the code. Ask your administrator to check your recovery email.",
  };
  function memoryStorage() {
    const memory = new Map();
    return {
      getItem: key => memory.get(key) ?? null,
      setItem: (key, value) => memory.set(key, value),
      removeItem: key => memory.delete(key),
      clear: () => memory.clear(),
    };
  }
  const storage = memoryStorage();
  let screen = "sign-in";
  let challenge;
  let resetUser;
  let pending = false;
  let notice = "";

  function createUser(username, userStorage = storage) {
    const sdk = window.AmazonCognitoIdentity;
    if (!sdk || !settings?.userPoolId || !settings.clientId) {
      throw new Error("CloudPulse sign-in is temporarily unavailable.");
    }
    const pool = new sdk.CognitoUserPool({
      UserPoolId: settings.userPoolId, ClientId: settings.clientId, Storage: userStorage,
    });
    return new sdk.CognitoUser({ Username: username, Pool: pool, Storage: userStorage });
  }

  function show(route) {
    if (route === "change-password" && !challenge) route = "sign-in";
    if (route === "reset-password" && !resetUser) route = "forgot-password";
    screen = route;
    const [title, description, action, fields] = screens[route];
    element("auth-title").textContent = title;
    element("auth-description").textContent = notice || description;
    notice = "";
    submit.textContent = action;
    submit.disabled = pending;
    errorMessage.textContent = "";
    for (const id of fieldsets) {
      const fieldset = element(id);
      fieldset.hidden = fieldset.disabled = !fields.includes(id);
    }
    for (const id of ["auth-password", "new-password", "confirm-password", "reset-code"]) element(id).value = "";
    const link = element("auth-link");
    link.href = route === "sign-in" || route === "reset-password" ? "#forgot-password" : "#sign-in";
    link.textContent = { "sign-in": "Forgot password?", "reset-password": "Request a new code" }[route] || "Back to sign in";
    if (route === "forgot-password" && !element("reset-email").value) {
      element("reset-email").value = element("auth-email").value;
    }
    if (route !== "change-password") {
      challenge = null;
      element("auth-attributes").replaceChildren();
    }
    element(fields[0]).querySelector("input")?.focus();
  }

  function authResult(run) {
    return new Promise((resolve, reject) => {
      const unsupported = () => reject(new Error("This account requires an additional sign-in step. Contact your administrator."));
      run({
        onSuccess: session => resolve({ session }),
        onFailure: reject,
        newPasswordRequired: (_, attributes) => resolve({ attributes: attributes || [] }),
        mfaRequired: unsupported, totpRequired: unsupported, mfaSetup: unsupported,
        selectMFAType: unsupported, customChallenge: unsupported,
      });
    });
  }

  function nextStep(user, result) {
    if (result.session) {
      const token = result.session.getIdToken();
      storage.clear();
      onAuthenticated(token.getJwtToken(), token.getExpiration() * 1000);
      return;
    }
    const attributes = element("auth-attributes");
    attributes.replaceChildren();
    const inputs = result.attributes.map(name => {
      const label = document.createElement("label");
      label.textContent = name.replace(/^custom:/, "").replaceAll("_", " ");
      const input = document.createElement("input");
      input.required = true;
      label.append(input);
      attributes.append(label);
      return [name, input];
    });
    challenge = { user, inputs };
    navigate("change-password");
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (pending) return;
    pending = true;
    submit.disabled = true;
    const action = submit.textContent;
    const submittedScreen = screen;
    submit.textContent = "Please wait…";
    errorMessage.textContent = "";
    try {
      if (screen === "sign-in") {
        const email = element("auth-email").value.trim();
        const user = createUser(email);
        const details = new window.AmazonCognitoIdentity.AuthenticationDetails({
          Username: email, Password: element("auth-password").value,
        });
        element("auth-password").value = "";
        const result = await authResult(callbacks => user.authenticateUser(details, callbacks));
        if (screen === submittedScreen) nextStep(user, result);
      } else if (screen === "forgot-password") {
        const user = createUser(element("reset-email").value.trim());
        await new Promise((resolve, reject) => user.forgotPassword({
          onSuccess: resolve, inputVerificationCode: resolve,
          onFailure: error => {
            if (error.code === "UserNotFoundException") resolve();
            else reject(error);
          },
        }));
        if (screen !== submittedScreen) return;
        resetUser = user;
        navigate("reset-password");
      } else {
        const password = element("new-password").value;
        if (password !== element("confirm-password").value) throw new Error("The passwords don’t match.");
        if (screen === "change-password") {
          const { user, inputs } = challenge;
          const values = Object.fromEntries(inputs.map(([name, input]) => [name, input.value.trim()]));
          const result = await authResult(callbacks => user.completeNewPasswordChallenge(password, values, callbacks));
          if (screen === submittedScreen) nextStep(user, result);
        } else {
          await new Promise((onSuccess, onFailure) =>
            resetUser.confirmPassword(element("reset-code").value.trim(), password, { onSuccess, onFailure }));
          if (screen !== submittedScreen) return;
          element("auth-email").value = element("reset-email").value;
          resetUser = null;
          notice = "Your password was reset. Sign in with the new password.";
          navigate("sign-in");
        }
      }
    } catch (error) {
      if (screen !== submittedScreen) return;
      errorMessage.textContent = error.code
        ? (Object.hasOwn(errors, error.code) ? errors[error.code] : "Couldn’t complete this request. Try again or contact your administrator.")
        : error.message || "Couldn’t complete this request. Try again.";
    } finally {
      submit.disabled = false;
      if (screen === submittedScreen) submit.textContent = action;
      pending = false;
    }
  });

  function clear() {
    storage.clear();
    challenge = resetUser = null;
    screen = "";
    form.reset();
    element("auth-attributes").replaceChildren();
  }

  async function changePassword({ username, email, subject }, currentPassword, newPassword, isCurrentSession) {
    const transientStorage = memoryStorage();
    const login = email || username;
    const verificationError = new Error("Your account could not be verified. Sign in again before changing the password.");
    try {
      const user = createUser(login, transientStorage);
      const details = new window.AmazonCognitoIdentity.AuthenticationDetails({
        Username: login, Password: currentPassword,
      });
      const result = await authResult(callbacks => user.authenticateUser(details, callbacks));
      if (!result.session || result.session.getIdToken().decodePayload().sub !== subject || !isCurrentSession()) {
        throw verificationError;
      }
      await new Promise((resolve, reject) => user.changePassword(currentPassword, newPassword,
        error => error ? reject(error) : resolve()));
    } catch (error) {
      if (error.code === "NotAuthorizedException") throw new Error("The current password could not be verified.");
      if (error === verificationError) throw error;
      throw new Error(Object.hasOwn(errors, error.code) ? errors[error.code] : "Cognito couldn’t change the password. Try again.");
    } finally {
      transientStorage.clear();
    }
  }

  return { show, clear, changePassword };
};
