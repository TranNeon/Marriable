"use client";

import {
	CircleCheckIcon,
	InfoIcon,
	Loader2Icon,
	OctagonXIcon,
	TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Toaster as Sonner, type ToasterProps } from "sonner";

type ResolvedTheme = "light" | "dark";

function readDocumentTheme(): ResolvedTheme {
	if (typeof document === "undefined") {
		return "light";
	}
	const root = document.documentElement;
	if (
		root.classList.contains("dark") ||
		root.getAttribute("data-theme") === "dark"
	) {
		return "dark";
	}
	return "light";
}

function useDocumentTheme(): ResolvedTheme {
	const [theme, setTheme] = useState<ResolvedTheme>("light");

	useEffect(() => {
		const sync = () => setTheme(readDocumentTheme());
		sync();

		const observer = new MutationObserver(sync);
		observer.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["class", "data-theme"],
		});

		const media = window.matchMedia("(prefers-color-scheme: dark)");
		media.addEventListener("change", sync);

		return () => {
			observer.disconnect();
			media.removeEventListener("change", sync);
		};
	}, []);

	return theme;
}

const Toaster = ({ theme, style, ...props }: ToasterProps) => {
	const resolvedTheme = useDocumentTheme();

	return (
		<Sonner
			theme={theme ?? resolvedTheme}
			className="toaster group"
			icons={{
				success: <CircleCheckIcon className="size-4" />,
				info: <InfoIcon className="size-4" />,
				warning: <TriangleAlertIcon className="size-4" />,
				error: <OctagonXIcon className="size-4" />,
				loading: <Loader2Icon className="size-4 animate-spin" />,
			}}
			style={
				{
					"--normal-bg": "var(--popover, var(--color-popover, #ffffff))",
					"--normal-text":
						"var(--popover-foreground, var(--color-popover-foreground, #171717))",
					"--normal-border": "var(--border, var(--color-border, #e5e5e5))",
					"--border-radius": "var(--radius, 0.625rem)",
					...style,
				} as React.CSSProperties
			}
			{...props}
		/>
	);
};

export { Toaster };
