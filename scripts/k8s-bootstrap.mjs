#!/usr/bin/env node
/**
 * Idempotent Kubernetes bootstrapper for Marriable (`pnpm k8s:bootstrap`).
 *
 * Sets up a fresh (or existing) Kubernetes cluster with:
 *   1. Namespace (default: marriable-sandboxes)
 *   2. Least-privilege ServiceAccount + Role + RoleBinding + Secret token
 *   3. Auto-detected kube-dns / CoreDNS ClusterIP
 *   4. Wildcard Nginx sandbox-gateway (routes both sandbox VMs and *.PUBLISH_BASE_DOMAIN)
 *   5. Optional cloudflared-publish Deployment (when Cloudflare tunnel creds exist or --cf-creds is passed)
 *   6. Writes scoped KUBE_API_TOKEN & KUBE_API_CA_DATA into .env (unless --no-env)
 *
 * Usage:
 *   pnpm k8s:bootstrap
 *   pnpm k8s:bootstrap -- --ssh master
 *   pnpm k8s:bootstrap -- --context my-cluster --service-type LoadBalancer --no-env
 *   pnpm k8s:bootstrap -- --ssh master --cf-creds /path/to/tunnel.json
 */

import fs from "node:fs";
import path from "node:path";
import { loadDotEnv, runKubectl } from "./lib/k8s-cli.mjs";

function parseArgs(argv) {
	const opts = {
		sshHost: process.env.KUBE_BOOTSTRAP_SSH || "",
		context: process.env.KUBE_CONTEXT || "",
		namespace: process.env.KUBE_NAMESPACE || "marriable-sandboxes",
		publishDomain: (
			process.env.PUBLISH_BASE_DOMAIN || "neonesta.me"
		).toLowerCase(),
		serviceType: process.env.GATEWAY_SERVICE_TYPE || "NodePort",
		nodePort: Number(process.env.GATEWAY_NODE_PORT || 30080),
		cfCredsFile: "",
		tunnelId: process.env.CLOUDFLARE_TUNNEL_ID || "",
		storageClass: process.env.KUBE_STORAGE_CLASS || "",
		storageSize: process.env.KUBE_WORKSPACE_STORAGE_SIZE || "5Gi",
		authVerifyUrl: process.env.SANDBOX_AUTH_VERIFY_URL || "",
		skipStorageProvisioner: false,
		writeEnv: true,
		envFile: path.resolve(process.cwd(), ".env"),
	};

	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--ssh" && argv[i + 1]) opts.sshHost = argv[++i];
		else if (a === "--context" && argv[i + 1]) opts.context = argv[++i];
		else if (a === "--namespace" && argv[i + 1]) opts.namespace = argv[++i];
		else if (a === "--publish-domain" && argv[i + 1])
			opts.publishDomain = argv[++i].toLowerCase();
		else if (a === "--service-type" && argv[i + 1])
			opts.serviceType = argv[++i];
		else if (a === "--node-port" && argv[i + 1])
			opts.nodePort = Number(argv[++i]);
		else if (a === "--cf-creds" && argv[i + 1]) opts.cfCredsFile = argv[++i];
		else if (a === "--tunnel-id" && argv[i + 1]) opts.tunnelId = argv[++i];
		else if (a === "--storage-class" && argv[i + 1])
			opts.storageClass = argv[++i];
		else if (a === "--storage-size" && argv[i + 1])
			opts.storageSize = argv[++i];
		else if (a === "--auth-verify-url" && argv[i + 1])
			opts.authVerifyUrl = argv[++i];
		else if (a === "--skip-storage-provisioner")
			opts.skipStorageProvisioner = true;
		else if (a === "--no-env") opts.writeEnv = false;
		else if (a === "--env-file" && argv[i + 1])
			opts.envFile = path.resolve(process.cwd(), argv[++i]);
		else if (a === "--help" || a === "-h") {
			console.log(`Usage: pnpm k8s:bootstrap -- [options]
  --ssh <host>             Run kubectl over SSH (e.g. --ssh master)
  --context <name>         Local kubectl context name
  --namespace <ns>         Target namespace (default: marriable-sandboxes)
  --publish-domain <dom>   Public publish base domain (default: neonesta.me)
  --service-type <type>    Gateway Service type: NodePort | LoadBalancer | ClusterIP
  --node-port <port>       Fixed NodePort when service-type=NodePort (default: 30080)
  --cf-creds <file>        Path to cloudflared tunnel credentials JSON
  --tunnel-id <uuid>       Cloudflare tunnel UUID (defaults to CLOUDFLARE_TUNNEL_ID)
  --storage-class <name>   Kubernetes StorageClass for /home/gem PVCs (default: auto/local-path)
  --storage-size <size>    Default PVC size per sandbox (default: 5Gi)
  --auth-verify-url <url>  Enable Nginx auth_request sandbox ownership check via verify URL (env: SANDBOX_AUTH_VERIFY_URL)
  --skip-storage-provisioner  Do not install Rancher local-path-provisioner if no StorageClass exists
  --no-env                 Do not update .env with minted KUBE_API_TOKEN`);
			process.exit(0);
		}
	}
	return opts;
}

function detectDnsIp(opts) {
	for (const svcName of ["kube-dns", "coredns"]) {
		const r = runKubectl(
			opts,
			[
				"-n",
				"kube-system",
				"get",
				"svc",
				svcName,
				"-o",
				"jsonpath={.spec.clusterIP}",
			],
			{ allowFailure: true },
		);
		if (r.ok && r.stdout && /^\d+\.\d+\.\d+\.\d+$/.test(r.stdout)) {
			return r.stdout;
		}
	}
	return "10.96.0.10";
}

const LOCAL_PATH_PROVISIONER_URL =
	"https://raw.githubusercontent.com/rancher/local-path-provisioner/v0.0.30/deploy/local-path-storage.yaml";

function ensureStorageClass(opts) {
	const scRes = runKubectl(opts, ["get", "sc", "-o", "json"], {
		allowFailure: true,
	});

	let items = [];
	if (scRes.ok && scRes.stdout) {
		try {
			items = JSON.parse(scRes.stdout).items ?? [];
		} catch {
			items = [];
		}
	}

	const defaultSc = items.find(
		(sc) =>
			sc?.metadata?.annotations?.[
				"storageclass.kubernetes.io/is-default-class"
			] === "true",
	);

	if (items.length === 0 && !opts.skipStorageProvisioner) {
		console.log(
			"[k8s:bootstrap] No StorageClass found; installing Rancher local-path-provisioner...",
		);
		const applySc = runKubectl(opts, [
			"apply",
			"-f",
			LOCAL_PATH_PROVISIONER_URL,
		]);
		console.log(applySc.stdout);

		runKubectl(opts, [
			"-n",
			"local-path-storage",
			"rollout",
			"status",
			"deploy/local-path-provisioner",
			"--timeout=90s",
		]);
		runKubectl(opts, [
			"patch",
			"storageclass",
			"local-path",
			"-p",
			'{"metadata":{"annotations":{"storageclass.kubernetes.io/is-default-class":"true"}}}',
		]);
		console.log(
			"[k8s:bootstrap] local-path-provisioner is Ready and set as default StorageClass.",
		);
		return opts.storageClass || "local-path";
	}

	const resolved =
		opts.storageClass ||
		defaultSc?.metadata?.name ||
		items[0]?.metadata?.name ||
		"local-path";
	console.log(`[k8s:bootstrap] StorageClass   : ${resolved}`);
	return resolved;
}

function escapeRegex(str) {
	return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildCoreManifests(opts, dnsIp) {
	const escapedDomain = escapeRegex(opts.publishDomain);
	const nodePortLine =
		opts.serviceType === "NodePort" ? `\n      nodePort: ${opts.nodePort}` : "";
	const authVerifyUrl = (opts.authVerifyUrl || "").trim();
	const authMaps = authVerifyUrl
		? `
    map $http_x_forwarded_proto $sandbox_cookie_attrs {
        https   "Path=/; HttpOnly; SameSite=None; Secure; Partitioned";
        default "Path=/; HttpOnly; SameSite=Lax";
    }

    map $request_uri $sandbox_token {
        ~[?&]token=([^&]+) $1;
        default "";
    }
`
		: "";
	const authLocations = authVerifyUrl
		? `        location = /_auth_verify {
            internal;
            set $auth_upstream ${authVerifyUrl};
            proxy_pass $auth_upstream;
            proxy_http_version 1.1;
            proxy_pass_request_body off;
            proxy_set_header Content-Length "";
            proxy_set_header X-Original-Host $http_host;
            proxy_set_header X-Original-URI $request_uri;
            proxy_set_header X-Sandbox-Token $sandbox_token;
            proxy_set_header Authorization $http_authorization;
            proxy_set_header Cookie $http_cookie;
        }

        location = /_marriable_auth {
            auth_request /_auth_verify;
            try_files /__marriable_auth_redirect__ @_marriable_auth_redirect;
        }

        location @_marriable_auth_redirect {
            absolute_redirect off;
            add_header Set-Cookie "marriable_sandbox_token=$arg_token; $sandbox_cookie_attrs" always;
            add_header Cache-Control "no-store" always;
            return 302 $safe_next;
        }`
		: `        location = /_marriable_auth {
            absolute_redirect off;
            add_header Cache-Control "no-store" always;
            return 302 $safe_next;
        }`;
	const rootAuthDirective = authVerifyUrl
		? "            auth_request /_auth_verify;\n"
		: "";

	return `apiVersion: v1
kind: Namespace
metadata:
  name: ${opts.namespace}
  labels:
    app.kubernetes.io/managed-by: marriable
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: marriable-controller
  namespace: ${opts.namespace}
---
apiVersion: v1
kind: Secret
metadata:
  name: marriable-controller-token
  namespace: ${opts.namespace}
  annotations:
    kubernetes.io/service-account.name: marriable-controller
type: kubernetes.io/service-account-token
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: marriable-sandbox-manager
  namespace: ${opts.namespace}
rules:
  - apiGroups: ["apps"]
    resources: ["deployments", "deployments/scale"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
  - apiGroups: [""]
    resources: ["services", "pods", "persistentvolumeclaims"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: marriable-sandbox-manager-binding
  namespace: ${opts.namespace}
subjects:
  - kind: ServiceAccount
    name: marriable-controller
    namespace: ${opts.namespace}
roleRef:
  kind: Role
  name: marriable-sandbox-manager
  apiGroup: rbac.authorization.k8s.io
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: sandbox-gateway-conf
  namespace: ${opts.namespace}
data:
  default.conf: |
    map $http_upgrade $connection_upgrade {
        default upgrade;
        ''      close;
    }

    map $arg_next $safe_next {
        ~^/[^/] $arg_next;
        default /;
    }
${authMaps}
    server {
        listen 80;
        # Published web apps on *.${opts.publishDomain}
        server_name ~^(?<sub>[a-z0-9-]+)\\.${escapedDomain}$;

        resolver ${dnsIp} valid=5s ipv6=off;

        location / {
            set $upstream http://pub-$sub.${opts.namespace}.svc.cluster.local:80;
            proxy_pass $upstream;
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection $connection_upgrade;
            proxy_set_header Host $http_host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto https;
            proxy_buffering off;
            proxy_cache off;
            proxy_read_timeout 3600s;
            proxy_send_timeout 3600s;
        }
    }

    server {
        listen 80;
        # Sandbox workspace routing: <vm-name>.<base-domain> -> <vm-name>.${opts.namespace}.svc.cluster.local:8080
        server_name ~^(?<vm>[a-z0-9-]+)\\..+$;

        resolver ${dnsIp} valid=5s ipv6=off;

        gzip on;
        gzip_proxied any;
        gzip_min_length 1024;
        gzip_types application/javascript text/css application/json image/svg+xml text/plain;

        location = /healthz {
            return 200 "ok\\n";
            add_header Content-Type text/plain;
        }

${authLocations}

        location / {
${rootAuthDirective}            set $upstream http://$vm.${opts.namespace}.svc.cluster.local:8080;
            proxy_pass $upstream;
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection $connection_upgrade;
            proxy_set_header Host $http_host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $scheme;
            proxy_buffering off;
            proxy_cache off;
            proxy_read_timeout 3600s;
            proxy_send_timeout 3600s;
        }
    }
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: sandbox-gateway
  namespace: ${opts.namespace}
  labels:
    app: sandbox-gateway
spec:
  replicas: 1
  selector:
    matchLabels:
      app: sandbox-gateway
  template:
    metadata:
      labels:
        app: sandbox-gateway
    spec:
      automountServiceAccountToken: false
      containers:
        - name: nginx
          image: nginx:1.27-alpine
          ports:
            - containerPort: 80
              name: http
          volumeMounts:
            - name: conf
              mountPath: /etc/nginx/conf.d/default.conf
              subPath: default.conf
          readinessProbe:
            httpGet:
              path: /healthz
              port: 80
            initialDelaySeconds: 2
            periodSeconds: 3
          resources:
            requests:
              cpu: "50m"
              memory: "32Mi"
            limits:
              cpu: "250m"
              memory: "128Mi"
      volumes:
        - name: conf
          configMap:
            name: sandbox-gateway-conf
---
apiVersion: v1
kind: Service
metadata:
  name: sandbox-gateway
  namespace: ${opts.namespace}
  labels:
    app: sandbox-gateway
spec:
  type: ${opts.serviceType}
  selector:
    app: sandbox-gateway
  ports:
    - name: http
      port: 80
      targetPort: 80${nodePortLine}
`;
}

function buildCloudflaredManifests(opts, credB64) {
	const secretBlock = credB64
		? `apiVersion: v1
kind: Secret
metadata:
  name: cloudflared-marriable-creds
  namespace: ${opts.namespace}
type: Opaque
data:
  credentials.json: ${credB64}
---
`
		: "";

	const configBlock = opts.tunnelId
		? `apiVersion: v1
kind: ConfigMap
metadata:
  name: cloudflared-marriable-config
  namespace: ${opts.namespace}
data:
  config.yaml: |
    tunnel: ${opts.tunnelId}
    credentials-file: /etc/cloudflared/creds/credentials.json
    no-autoupdate: true
    ingress:
      - hostname: "*.${opts.publishDomain}"
        service: http://sandbox-gateway.${opts.namespace}.svc.cluster.local:80
      - service: http_status:404
---
`
		: "";

	return `${secretBlock}${configBlock}apiVersion: apps/v1
kind: Deployment
metadata:
  name: cloudflared-publish
  namespace: ${opts.namespace}
  labels:
    app: cloudflared-publish
spec:
  replicas: 1
  selector:
    matchLabels:
      app: cloudflared-publish
  template:
    metadata:
      labels:
        app: cloudflared-publish
    spec:
      automountServiceAccountToken: false
      containers:
        - name: cloudflared
          image: cloudflare/cloudflared:latest
          args:
            - tunnel
            - --config
            - /etc/cloudflared/config/config.yaml
            - --protocol
            - http2
            - run
          volumeMounts:
            - name: config
              mountPath: /etc/cloudflared/config
              readOnly: true
            - name: creds
              mountPath: /etc/cloudflared/creds
              readOnly: true
          resources:
            requests:
              cpu: "50m"
              memory: "64Mi"
            limits:
              cpu: "250m"
              memory: "256Mi"
      volumes:
        - name: config
          configMap:
            name: cloudflared-marriable-config
        - name: creds
          secret:
            secretName: cloudflared-marriable-creds
`;
}

function updateDotEnv(envFile, updates) {
	const existing = fs.existsSync(envFile)
		? fs.readFileSync(envFile, "utf8").split(/\r?\n/)
		: [];
	const keys = new Set(Object.keys(updates));
	const filtered = existing.filter((line) => {
		const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
		return !(m && keys.has(m[1]));
	});
	while (filtered.length > 0 && filtered[filtered.length - 1] === "") {
		filtered.pop();
	}
	for (const [k, v] of Object.entries(updates)) {
		filtered.push(`${k}=${v}`);
	}
	fs.writeFileSync(envFile, `${filtered.join("\n")}\n`, "utf8");
}

async function main() {
	loadDotEnv(path.resolve(process.cwd(), ".env"));
	const opts = parseArgs(process.argv.slice(2));
	const targetLabel = opts.sshHost
		? `ssh://${opts.sshHost}`
		: opts.context || "current kubectl context";

	console.log(`[k8s:bootstrap] Target cluster : ${targetLabel}`);
	console.log(`[k8s:bootstrap] Namespace      : ${opts.namespace}`);
	console.log(`[k8s:bootstrap] Publish domain : *.${opts.publishDomain}`);
	console.log(
		`[k8s:bootstrap] Gateway svc    : ${opts.serviceType}${opts.serviceType === "NodePort" ? ` (:${opts.nodePort})` : ""}`,
	);
	console.log(
		`[k8s:bootstrap] Auth verify    : ${opts.authVerifyUrl || "disabled (local dev mode)"}`,
	);

	// 1. Detect cluster DNS ClusterIP & ensure StorageClass for persistent /home/gem volumes
	const dnsIp = detectDnsIp(opts);
	console.log(`[k8s:bootstrap] Detected DNS   : ${dnsIp}`);
	const resolvedStorageClass = ensureStorageClass(opts);

	// 2. Apply namespace, least-privilege RBAC, and sandbox-gateway
	const manifest = buildCoreManifests(opts, dnsIp);
	const applyRes = runKubectl(opts, ["apply", "-f", "-"], { stdin: manifest });
	console.log(applyRes.stdout);

	// Restart sandbox-gateway to pick up any ConfigMap changes cleanly
	runKubectl(opts, [
		"-n",
		opts.namespace,
		"rollout",
		"restart",
		"deploy/sandbox-gateway",
	]);
	runKubectl(opts, [
		"-n",
		opts.namespace,
		"rollout",
		"status",
		"deploy/sandbox-gateway",
		"--timeout=90s",
	]);
	console.log("[k8s:bootstrap] sandbox-gateway is Ready.");

	// 3. Deploy cloudflared-publish if credentials file provided or Secret already exists
	const existingCfSecret = runKubectl(
		opts,
		["-n", opts.namespace, "get", "secret", "cloudflared-marriable-creds"],
		{ allowFailure: true },
	);
	if (opts.cfCredsFile || existingCfSecret.ok) {
		const credB64 = opts.cfCredsFile
			? fs.readFileSync(opts.cfCredsFile).toString("base64")
			: "";
		const cfManifest = buildCloudflaredManifests(opts, credB64);
		const cfRes = runKubectl(opts, ["apply", "-f", "-"], { stdin: cfManifest });
		console.log(cfRes.stdout);
		runKubectl(opts, [
			"-n",
			opts.namespace,
			"rollout",
			"status",
			"deploy/cloudflared-publish",
			"--timeout=90s",
		]);
		console.log("[k8s:bootstrap] cloudflared-publish is Ready.");
	} else {
		console.log(
			"[k8s:bootstrap] Skipping cloudflared-publish (pass --cf-creds <tunnel.json> --tunnel-id <id> to enable *.neonesta.me publishing).",
		);
	}

	// 4. Wait briefly for ServiceAccount token Secret to be populated by kube-controller-manager
	let token = "";
	let caData = "";
	for (let i = 0; i < 15; i++) {
		const t = runKubectl(
			opts,
			[
				"-n",
				opts.namespace,
				"get",
				"secret",
				"marriable-controller-token",
				"-o",
				"jsonpath={.data.token}",
			],
			{ allowFailure: true },
		);
		const c = runKubectl(
			opts,
			[
				"-n",
				opts.namespace,
				"get",
				"secret",
				"marriable-controller-token",
				"-o",
				"jsonpath={.data.ca\\.crt}",
			],
			{ allowFailure: true },
		);
		if (t.ok && t.stdout) {
			token = Buffer.from(t.stdout, "base64").toString("utf8").trim();
			caData = c.stdout.trim();
			break;
		}
		await new Promise((r) => setTimeout(r, 1000));
	}

	if (!token) {
		throw new Error(
			"Timed out waiting for marriable-controller-token Secret to populate.",
		);
	}

	if (opts.writeEnv) {
		const updates = {
			SANDBOX_PROVIDER: "kubernetes",
			KUBE_NAMESPACE: opts.namespace,
			KUBE_API_TOKEN: token,
			PUBLISH_BASE_DOMAIN: opts.publishDomain,
			KUBE_PERSISTENT_STORAGE: "true",
			KUBE_STORAGE_CLASS: resolvedStorageClass,
			KUBE_WORKSPACE_STORAGE_SIZE: opts.storageSize,
		};
		if (caData) updates.KUBE_API_CA_DATA = caData;
		updateDotEnv(opts.envFile, updates);
		console.log(
			`[k8s:bootstrap] Updated ${path.basename(opts.envFile)} with scoped KUBE_API_TOKEN (len=${token.length}), KUBE_API_CA_DATA, and KUBE_STORAGE_CLASS=${resolvedStorageClass}.`,
		);
	} else {
		console.log(
			`[k8s:bootstrap] --no-env specified; ServiceAccount token is ready in secret/${opts.namespace}/marriable-controller-token.`,
		);
	}

	console.log("[k8s:bootstrap] Cluster bootstrap complete!");
}

main().catch((err) => {
	console.error(
		"[k8s:bootstrap] ERROR:",
		err instanceof Error ? err.message : err,
	);
	process.exit(1);
});
