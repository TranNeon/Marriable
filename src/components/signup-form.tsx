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

const schema = z
	.object({
		name: z.string().trim().min(1, "Name is required"),
		email: z.string().trim().email("Please enter a valid email address"),
		password: z.string().min(8, "Password must be at least 8 characters"),
		confirmPassword: z.string().min(1, "Please confirm your password"),
	})
	.refine((data) => data.password === data.confirmPassword, {
		message: "Passwords do not match",
		path: ["confirmPassword"],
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

export function SignupForm({ ...props }: React.ComponentProps<typeof Card>) {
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
		const fallback = "Sign up failed. Please try again.";

		try {
			const result = await authClient.signUp.email({
				email: data.email.trim(),
				password: data.password,
				name: data.name.trim(),
				callbackURL: "/projects",
			});

			if (result.error) {
				const message = getAuthErrorMessage(result.error, fallback);
				setSubmitError(message);
				toast.error(message);
				return;
			}

			toast.success("Account created! Welcome to Marriable.");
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
		<Card {...props}>
			<CardHeader>
				<CardTitle>Create an account</CardTitle>
				<CardDescription>
					Enter your information below to create your account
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
						<Field data-invalid={Boolean(errors.name)}>
							<FieldLabel htmlFor="name">Full Name</FieldLabel>
							<Input
								id="name"
								type="text"
								autoComplete="name"
								placeholder="John Doe"
								aria-invalid={Boolean(errors.name)}
								{...register("name")}
							/>
							{errors.name && <FieldError>{errors.name.message}</FieldError>}
						</Field>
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
							{errors.email && <FieldError>{errors.email.message}</FieldError>}
						</Field>
						<Field data-invalid={Boolean(errors.password)}>
							<FieldLabel htmlFor="password">Password</FieldLabel>
							<Input
								id="password"
								type="password"
								autoComplete="new-password"
								aria-invalid={Boolean(errors.password)}
								{...register("password")}
							/>
							<FieldDescription>
								Must be at least 8 characters long.
							</FieldDescription>
							{errors.password && (
								<FieldError>{errors.password.message}</FieldError>
							)}
						</Field>
						<Field data-invalid={Boolean(errors.confirmPassword)}>
							<FieldLabel htmlFor="confirm-password">
								Confirm Password
							</FieldLabel>
							<Input
								id="confirm-password"
								type="password"
								autoComplete="new-password"
								aria-invalid={Boolean(errors.confirmPassword)}
								{...register("confirmPassword")}
							/>
							{errors.confirmPassword && (
								<FieldError>{errors.confirmPassword.message}</FieldError>
							)}
						</Field>
						<FieldGroup>
							<Field>
								<Button type="submit" disabled={isSubmitting}>
									{isSubmitting ? "Creating..." : "Create Account"}
								</Button>
								{/*<Button variant="outline" type="button">
                  Sign up with Google
                </Button>*/}
								<FieldDescription className="px-6 text-center">
									Already have an account? <a href="/signin">Sign in</a>
								</FieldDescription>
							</Field>
						</FieldGroup>
					</FieldGroup>
				</form>
			</CardContent>
		</Card>
	);
}
