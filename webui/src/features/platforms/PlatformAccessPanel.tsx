import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Check, Copy, Info } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../components/ui/Button";
import { Input } from "../../components/ui/Input";
import { useI18n } from "../../i18n";
import { getEnvConfig } from "../systemConfig/api";
import { PlatformTokenDisplay } from "./PlatformTokenDisplay";
import {
  copyTextToClipboard,
  normalizeProxyHostInput,
  readStoredProxyHost,
  resolveEffectiveProxyHost,
  saveStoredProxyHost,
} from "./singleNodePlatform";

const TOKEN_PLACEHOLDER = "<token>";
const MASKED_TOKEN_PREVIEW = "••••••••";

type ProxyEndpoint = { scheme: string; host: string };

function formatHostWithPort(hostname: string, port: number): string {
  const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return port ? `${host}:${port}` : host;
}

function configuredApiEndpoint(): ProxyEndpoint | null {
  const apiBase = import.meta.env.VITE_API_BASE_URL?.trim();
  if (!apiBase || !/^https?:\/\//i.test(apiBase)) {
    return null;
  }
  try {
    const url = new URL(apiBase);
    return { scheme: url.protocol.replace(/:$/, ""), host: url.host };
  } catch {
    return null;
  }
}

function currentProxyEndpoint(fallbackPort: number): ProxyEndpoint {
  const configured = configuredApiEndpoint();
  if (configured) {
    return configured;
  }

  if (typeof window === "undefined") {
    return { scheme: "http", host: fallbackPort ? `127.0.0.1:${fallbackPort}` : "127.0.0.1:2260" };
  }

  const scheme = currentScheme();
  const expectedPort = fallbackPort || 2260;
  const currentPort = Number(window.location.port);
  if (import.meta.env.DEV && window.location.hostname && currentPort && currentPort !== expectedPort) {
    return { scheme, host: formatHostWithPort(window.location.hostname, expectedPort) };
  }
  if (window.location.host) {
    return { scheme, host: window.location.host };
  }
  return {
    scheme,
    host: window.location.hostname
      ? formatHostWithPort(window.location.hostname, expectedPort)
      : `127.0.0.1:${expectedPort}`,
  };
}

function currentScheme(): string {
  if (typeof window === "undefined" || !window.location.protocol) {
    return "http";
  }
  return window.location.protocol.replace(/:$/, "");
}

// Encode a URL segment/userinfo component, but keep literal placeholder
// and display mask readable instead of percent-encoding them.
function encodeSegment(value: string): string {
  if (value === TOKEN_PLACEHOLDER || value === MASKED_TOKEN_PREVIEW) {
    return value;
  }
  return encodeURIComponent(value);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

type ParsedTarget = { protocol: string; rest: string };

function parseTarget(raw: string): ParsedTarget | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const withScheme = /^[a-zA-Z][\w+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  const protocol = url.protocol.replace(/:$/, "").toLowerCase();
  if (protocol !== "http" && protocol !== "https") {
    return null;
  }
  const path = url.pathname === "/" ? "" : url.pathname;
  return { protocol, rest: `${url.host}${path}${url.search}` };
}

type AccessUrls = {
  httpForward: string;
  socksForward: string;
  reverseUrl: string;
  curlForward: string;
  curlReverse: string;
};

function buildAccessUrls(params: {
  platformName: string;
  account: string;
  tokenValue: string;
  proxyTokenSet: boolean;
  forwardHost: string;
  reverseHost: string;
  scheme: string;
  parsedTarget: ParsedTarget | null;
}): AccessUrls {
  const { platformName, account, tokenValue, proxyTokenSet, forwardHost, reverseHost, scheme, parsedTarget } = params;
  const platform = platformName.trim() || "Default";
  const acc = account.trim();
  const sep = ".";

  const identityRaw = acc ? `${platform}${sep}${acc}` : platform;
  const identityEnc = acc
    ? `${encodeSegment(platform)}${sep}${encodeSegment(acc)}`
    : encodeSegment(platform);

  const forwardToken = tokenValue || (proxyTokenSet ? TOKEN_PLACEHOLDER : "");
  const forwardCredential = forwardToken ? `${identityRaw}:${forwardToken}` : identityRaw;
  const userInfo = forwardToken ? `${identityEnc}:${encodeSegment(forwardToken)}` : identityEnc;

  const httpForward = `http://${userInfo}@${forwardHost}`;
  const socksForward = `socks5h://${userInfo}@${forwardHost}`;

  const reverseTokenSeg = tokenValue
    ? encodeSegment(tokenValue)
    : proxyTokenSet
      ? TOKEN_PLACEHOLDER
      : "";
  const reverseUrl = parsedTarget
    ? `${scheme}://${reverseHost}/${reverseTokenSeg}/${identityEnc}/${parsedTarget.protocol}/${parsedTarget.rest}`
    : "";

  const curlForward = [
    "curl",
    "-x",
    shellQuote(`http://${forwardHost}`),
    "-U",
    shellQuote(forwardCredential),
    shellQuote("https://api.ipify.org"),
  ].join(" ");
  const curlReverse = reverseUrl ? `curl ${shellQuote(reverseUrl)}` : "";

  return { httpForward, socksForward, reverseUrl, curlForward, curlReverse };
}

type CopyFieldProps = {
  label: string;
  displayValue: string;
  copyValue: string;
  hint?: string;
  copyLabel: string;
  copiedLabel: string;
  failedLabel: string;
};

function CopyField({
  label,
  displayValue,
  copyValue,
  hint,
  copyLabel,
  copiedLabel,
  failedLabel,
}: CopyFieldProps) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [announcement, setAnnouncement] = useState("");
  const timerRef = useRef<number | null>(null);
  const lastAnnouncementRef = useRef("");

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    const ok = await copyTextToClipboard(copyValue);
    setCopyStatus(ok ? "copied" : "failed");

    let message = ok ? copiedLabel : failedLabel;
    if (message === lastAnnouncementRef.current) {
      message += "\u00A0";
    }
    lastAnnouncementRef.current = message;
    setAnnouncement(message);

    timerRef.current = window.setTimeout(() => {
      setCopyStatus("idle");
      setAnnouncement("");
    }, 1500);
  };

  const buttonText =
    copyStatus === "copied" ? copiedLabel : copyStatus === "failed" ? failedLabel : copyLabel;

  return (
    <div className="platform-access-field">
      <div className="platform-access-field-head">
        <span className="platform-access-field-label">{label}</span>
        {hint ? <span className="platform-access-field-hint">{hint}</span> : null}
      </div>
      <div className="platform-access-field-body">
        <code className="platform-access-value" title={displayValue}>
          {displayValue}
        </code>
        <Button
          variant="secondary"
          size="sm"
          aria-label={`${buttonText} ${label}`}
          data-copied={copyStatus === "copied" ? "" : undefined}
          data-failed={copyStatus === "failed" ? "" : undefined}
          onClick={() => void handleCopy()}
          className="platform-access-copy-btn"
        >
          {copyStatus === "copied" ? (
            <Check size={14} aria-hidden="true" />
          ) : copyStatus === "failed" ? (
            <AlertTriangle size={14} aria-hidden="true" />
          ) : (
            <Copy size={14} aria-hidden="true" />
          )}
          {buttonText}
        </Button>
        <span className="visually-hidden" role="status" aria-live="polite">
          {announcement}
        </span>
      </div>
    </div>
  );
}

type PlatformAccessPanelProps = {
  platformName: string;
  platformToken: string;
};

export function PlatformAccessPanel({ platformName, platformToken }: PlatformAccessPanelProps) {
  const { t } = useI18n();
  const [account, setAccount] = useState("");
  const [tokenVisible, setTokenVisible] = useState(false);
  const [proxyHostOverride, setProxyHostOverride] = useState(readStoredProxyHost);
  const [target, setTarget] = useState("https://api.ipify.org");

  const envQuery = useQuery({
    queryKey: ["system-env-config"],
    queryFn: getEnvConfig,
    staleTime: 60_000,
  });

  const env = envQuery.data;
  const proxyTokenSet = env?.proxy_token_set ?? true;
  const fallbackPort = env?.resin_port ?? 2260;
  const endpoint = currentProxyEndpoint(fallbackPort);
  const envPublicProxyHost = normalizeProxyHostInput(env?.public_proxy_host);
  const forwardHost = resolveEffectiveProxyHost({
    envPublicProxyHost,
    overrideHost: proxyHostOverride,
    fallbackPort,
  });
  const reverseHost = endpoint.host;
  const scheme = endpoint.scheme;
  const trimmedPlatformToken = platformToken.trim();

  const handleProxyHostChange = (value: string) => {
    setProxyHostOverride(value);
    saveStoredProxyHost(value);
  };

  const { copyUrls, displayUrls } = useMemo(() => {
    const parsedTarget = parseTarget(target);
    const shared = {
      platformName,
      account,
      proxyTokenSet,
      forwardHost,
      reverseHost,
      scheme,
      parsedTarget,
    };

    const realUrls = buildAccessUrls({
      ...shared,
      tokenValue: trimmedPlatformToken,
    });

    const maskedUrls =
      trimmedPlatformToken && !tokenVisible
        ? buildAccessUrls({
            ...shared,
            tokenValue: MASKED_TOKEN_PREVIEW,
          })
        : realUrls;

    return { copyUrls: realUrls, displayUrls: maskedUrls };
  }, [
    platformName,
    account,
    trimmedPlatformToken,
    tokenVisible,
    proxyTokenSet,
    forwardHost,
    reverseHost,
    scheme,
    target,
  ]);

  const copyLabel = t("复制");
  const copiedLabel = t("已复制");
  const failedLabel = t("复制失败");

  return (
    <section className="platform-detail-tabpanel platform-access-section">
      <div className="platform-drawer-section-head">
        <h4>{t("接入方式")}</h4>
        <p>{t("使用当前平台专属 Token，一键复制正向/反向代理地址。")}</p>
      </div>

      <div className="platform-access-inputs">
        <div className="field-group">
          <label className="field-label" htmlFor="access-account">
            {t("业务账号（可选）")}
          </label>
          <Input
            id="access-account"
            placeholder={t("例如 user_tom，留空则只按平台路由")}
            value={account}
            onChange={(event) => setAccount(event.target.value)}
          />
        </div>

        <div className="field-group">
          <span className="field-label field-label-with-info">
            <span>{t("平台专属 Token")}</span>
            <span
              className="subscription-info-icon"
              title={t("每个平台自动生成的独立访问凭证，仅对当前平台生效。点击眼睛图标可明文查看。")}
              aria-label={t("每个平台自动生成的独立访问凭证，仅对当前平台生效。点击眼睛图标可明文查看。")}
              tabIndex={0}
            >
              <Info size={13} aria-hidden="true" />
            </span>
          </span>
          <PlatformTokenDisplay
            token={trimmedPlatformToken}
            variant="default"
            platformName={platformName}
            visible={tokenVisible}
            onVisibleChange={setTokenVisible}
            className="platform-access-token-display"
          />
          <p className="muted" style={{ marginTop: 4, fontSize: 12 }}>
            {!trimmedPlatformToken
              ? proxyTokenSet
                ? t("当前平台尚未生成专属 Token，地址中将以 <token> 占位。")
                : t("当前代理免认证且未生成专属 Token。")
              : tokenVisible
                ? t("当前已明文展示专属 Token 与下方接入地址。")
                : t("默认隐藏专属 Token，点击眼睛图标可明文查看；点击复制按钮将始终复制包含真实 Token 的可用地址。")}
          </p>
        </div>

        <div className="field-group">
          <label className="field-label field-label-with-info" htmlFor="access-proxy-host">
            <span>{t("正向代理地址（可选）")}</span>
            <span
              className="subscription-info-icon"
              title={t(
                "用于正向代理示例与单节点专属平台一键复制。留空默认使用后端 RESIN_PUBLIC_PROXY_HOST，未配置时回退当前访问地址。仅保存在浏览器本地。"
              )}
              aria-label={t(
                "用于正向代理示例与单节点专属平台一键复制。留空默认使用后端 RESIN_PUBLIC_PROXY_HOST，未配置时回退当前访问地址。仅保存在浏览器本地。"
              )}
              tabIndex={0}
            >
              <Info size={13} aria-hidden="true" />
            </span>
          </label>
          <Input
            id="access-proxy-host"
            name="public_proxy_host"
            placeholder={envPublicProxyHost || reverseHost}
            value={proxyHostOverride}
            onChange={(event) => handleProxyHostChange(event.target.value)}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-describedby="access-proxy-host-help"
          />
          <p id="access-proxy-host-help" className="muted" style={{ marginTop: 4, fontSize: 12 }}>
            {proxyHostOverride.trim()
              ? t("当前使用浏览器本地覆盖地址（同步用于单节点一键复制）。清空可恢复默认。")
              : envPublicProxyHost
                ? t("当前默认使用服务端配置 RESIN_PUBLIC_PROXY_HOST：{{host}}", { host: envPublicProxyHost })
                : t("留空默认使用当前访问地址，可填写公网 IP:端口（如 1.2.3.4:38150）。")}
          </p>
        </div>
      </div>

      <div className="platform-access-group">
        <h5>{t("正向代理")}</h5>
        <CopyField
          label={t("HTTP 正向代理")}
          displayValue={displayUrls.httpForward}
          copyValue={copyUrls.httpForward}
          copyLabel={copyLabel}
          copiedLabel={copiedLabel}
          failedLabel={failedLabel}
        />
        <CopyField
          label={t("SOCKS5 正向代理")}
          displayValue={displayUrls.socksForward}
          copyValue={copyUrls.socksForward}
          copyLabel={copyLabel}
          copiedLabel={copiedLabel}
          failedLabel={failedLabel}
        />
        <CopyField
          label={t("curl 示例")}
          displayValue={displayUrls.curlForward}
          copyValue={copyUrls.curlForward}
          copyLabel={copyLabel}
          copiedLabel={copiedLabel}
          failedLabel={failedLabel}
        />
      </div>

      <div className="platform-access-group">
        <h5>{t("反向代理")}</h5>
        <div className="field-group">
          <label className="field-label" htmlFor="access-target">
            {t("目标网址")}
          </label>
          <Input
            id="access-target"
            placeholder={t("例如 https://api.ipify.org")}
            value={target}
            onChange={(event) => setTarget(event.target.value)}
          />
        </div>
        {copyUrls.reverseUrl ? (
          <>
            <CopyField
              label={t("反向代理地址")}
              displayValue={displayUrls.reverseUrl}
              copyValue={copyUrls.reverseUrl}
              copyLabel={copyLabel}
              copiedLabel={copiedLabel}
              failedLabel={failedLabel}
            />
            <CopyField
              label={t("curl 示例")}
              displayValue={displayUrls.curlReverse}
              copyValue={copyUrls.curlReverse}
              copyLabel={copyLabel}
              copiedLabel={copiedLabel}
              failedLabel={failedLabel}
            />
          </>
        ) : (
          <p className="muted" style={{ fontSize: 12 }}>
            {t("请输入合法的 http/https 目标网址以生成反向代理地址。")}
          </p>
        )}
      </div>
    </section>
  );
}
