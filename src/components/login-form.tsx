import { zodResolver } from "@hookform/resolvers/zod";
import { useNavigate } from "@tanstack/react-router";
import { AlertCircle } from "lucide-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import * as z from "zod";
import { Button } from "#/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "#/components/ui/card";
import {
	Field,
	FieldDescription,
	FieldError,
	FieldGroup,
	FieldLabel,
} from "#/components/ui/field";
import { Input } from "#/components/ui/input";
import { authClient } from "#/lib/auth-client";
import { cn } from "#/lib/utils";

const schema = z.object({
	email: z.string().trim().email("Please enter a valid email address"),
	password: z.string().min(8, "Password must be at least 8 characters"),
});

type FormData = z.infer<typeof schema>;

function getAuthErrorMessage(
	error:
		| {
				message?: string;
				statusText?: string;
				code?: string;
				status?: number;
		  }
		| null
		| undefined,
	fallback: string,
): string {
	const message = error?.message?.trim();
	if (message) return message;
	const statusText = error?.statusText?.trim();
	if (statusText) return statusText;
	if (error?.code) return `${fallback} (${error.code})`;
	if (error?.status) return `${fallback} (HTTP ${error.status})`;
	return fallback;
}

export function LoginForm({
	className,
	...props
}: React.ComponentProps<"div">) {
	const navigate = useNavigate();
	const [submitError, setSubmitError] = useState<string | null>(null);
	const {
		register,
		handleSubmit,
		formState: { errors, isSubmitting },
	} = useForm<FormData>({
		resolver: zodResolver(schema),
	});

	const onSubmit = async (data: FormData) => {
		setSubmitError(null);
		const fallback = "Sign in failed. Please check your email and password.";

		try {
			const result = await authClient.signIn.email({
				email: data.email.trim(),
				password: data.password,
				callbackURL: "/projects",
				rememberMe: false,
			});

			if (result.error) {
				const message = getAuthErrorMessage(result.error, fallback);
				setSubmitError(message);
				toast.error(message);
				return;
			}

			toast.success("Signed in successfully.");
			await navigate({ to: "/projects" });
		} catch (err) {
			const message =
				err instanceof Error && err.message.trim()
					? err.message.trim()
					: fallback;
			setSubmitError(message);
			toast.error(message);
		}
	};

	return (
		<div className={cn("flex flex-col gap-6", className)} {...props}>
			<Card>
				<CardHeader>
					<CardTitle>Login to your account</CardTitle>
					<CardDescription>
						Enter your email below to login to your account
					</CardDescription>
				</CardHeader>
				<CardContent>
					<form onSubmit={handleSubmit(onSubmit)} noValidate>
						<FieldGroup>
							{submitError && (
								<div
									role="alert"
									className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
								>
									<AlertCircle className="mt-0.5 size-4 shrink-0" />
									<span>{submitError}</span>
								</div>
							)}
							<Field data-invalid={Boolean(errors.email)}>
								<FieldLabel htmlFor="email">Email</FieldLabel>
								<Input
									id="email"
									type="email"
									autoComplete="email"
									placeholder="m@example.com"
									aria-invalid={Boolean(errors.email)}
									{...register("email")}
								/>
								{errors.email && (
									<FieldError>{errors.email.message}</FieldError>
								)}
							</Field>
							<Field data-invalid={Boolean(errors.password)}>
								<div className="flex items-center">
									<FieldLabel htmlFor="password">Password</FieldLabel>
									<a
										href="/signup"
										className="ml-auto inline-block text-sm underline-offset-4 hover:underline"
									>
										Forgot your password?
									</a>
								</div>
								<Input
									id="password"
									type="password"
									autoComplete="current-password"
									aria-invalid={Boolean(errors.password)}
									{...register("password")}
								/>
								{errors.password && (
									<FieldError>{errors.password.message}</FieldError>
								)}
							</Field>
							<Field>
								<Button type="submit" disabled={isSubmitting}>
									{isSubmitting ? "Signing in..." : "Login"}
								</Button>
								{/*<Button variant="outline" type="button">
									Login with Google
								</Button>*/}
								<FieldDescription className="text-center">
									Don't have an account? <a href="/signup">Sign up</a>
								</FieldDescription>
							</Field>
						</FieldGroup>
					</form>
				</CardContent>
			</Card>
		</div>
	);
}
