import type { ApplicationSpec, ServiceSpec } from "@logistack/contracts";
import {
	type CompileServiceInput,
	compileService,
	serviceFiles,
} from "../src/compile-service.ts";

export const appSpec = (
	over: Partial<ApplicationSpec> = {},
): ApplicationSpec => ({
	kind: "application",
	source: { type: "image", image: "nginx:1.27" },
	build: { type: "image" },
	ports: [{ target: 8080, protocol: "tcp" }],
	replicas: 2,
	resources: { cpu: 0.5, memoryMb: 256 },
	placement: [],
	...over,
});

export type ServiceSpecInput = CompileServiceInput["service"]["spec"];

type Over = Partial<Omit<CompileServiceInput, "service">> & {
	spec?: ServiceSpecInput;
	service?: Partial<CompileServiceInput["service"]>;
};

export const input = (over: Over = {}): CompileServiceInput => {
	const { spec, service, ...rest } = over;
	return {
		service: {
			id: "svc_app1",
			organizationId: "org_acme",
			environmentId: "env_prod",
			slug: "web",
			desiredState: "running",
			spec: spec ?? appSpec(),
			...service,
		} as CompileServiceInput["service"],
		deploymentId: "dep_one",
		image: "registry.example.com/org/web:dep_one",
		env: { API_KEY: "s3cret" },
		context: {
			project: "Shop",
			environment: "production",
			service: "Web",
			domains: [],
		},
		mounts: [],
		domains: [],
		networks: { environment: "net-env", ingress: "net-ingress" },
		fileIds: {},
		...rest,
	};
};

/** Compiles with every config and secret already created, as the worker does. */
export const compile = (over: Over = {}) => {
	const i = input(over);
	i.fileIds = Object.fromEntries(
		serviceFiles(i).map((f) => [f.name, `id-${f.name}`]),
	);
	const spec = compileService(i);
	return {
		spec,
		task: spec.TaskTemplate,
		box: spec.TaskTemplate.ContainerSpec,
	};
};

export const database = (
	engine: Extract<ServiceSpec, { kind: "database" }>["engine"],
	version = "17",
): ServiceSpecInput => ({
	kind: "database",
	engine,
	version,
	credentialsRef: "env",
	resources: {},
});
