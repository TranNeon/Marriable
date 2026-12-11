import { Link, useNavigate } from "@tanstack/react-router";
import { authClient } from "#/lib/auth-client";
import ThemeToggle from "./ThemeToggle";
import { Button } from "./ui/button";

export default function Header() {
	const navigate = useNavigate();
	const { data: session, isPending } = authClient.useSession();

	const handleSignOut = async () => {
		await authClient.signOut();
		navigate({ to: "/" });
	};

	return (
		<header className="sticky top-0 z-50 border-b border-[var(--line)] bg-[var(--header-bg)] px-4 backdrop-blur-lg">
			<nav className="page-wrap flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-3 sm:py-4">
				<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm font-semibold">
					{!isPending && session ? (
						<>
							<Link
								to="/dashboard"
								className="nav-link"
								activeProps={{ className: "nav-link is-active" }}
							>
								Dashboard
							</Link>
							<Link
								to="/projects"
								className="nav-link"
								activeProps={{ className: "nav-link is-active" }}
							>
								My projects
							</Link>
							<Button type="button" variant="outline" onClick={handleSignOut}>
								Sign out
							</Button>
						</>
					) : !isPending ? (
						<>
							<Link
								to="/signin"
								className="nav-link"
								activeProps={{ className: "nav-link is-active" }}
							>
								Sign in
							</Link>
							<Link
								to="/signup"
								className="nav-link"
								activeProps={{ className: "nav-link is-active" }}
							>
								Sign up
							</Link>
						</>
					) : null}
				</div>
				<ThemeToggle />
			</nav>
		</header>
	);
}
