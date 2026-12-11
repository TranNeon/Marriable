import { useEffect, useId, useRef, useState } from "react";
import "./Dropdown.css";

interface HoverSelectItem {
	name: string | null;
	value: string | number;
}

interface HoverSelectProps {
	items: HoverSelectItem[] | undefined;
	action: (value: string | number) => void;
	value?: string | number;
	placeholder?: string;
}

export default function HoverSelect({
	items,
	action,
	value,
	placeholder = "Select an option",
}: HoverSelectProps) {
	const [isOpen, setIsOpen] = useState(false);
	const [selectedItemName, setSelectedItemName] = useState(placeholder);
	const containerRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const listboxId = useId();

	useEffect(() => {
		if (!isOpen) return;

		const handlePointerDown = (event: PointerEvent) => {
			if (
				containerRef.current &&
				!containerRef.current.contains(event.target as Node)
			) {
				setIsOpen(false);
			}
		};

		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setIsOpen(false);
				triggerRef.current?.focus();
			}
		};

		document.addEventListener("pointerdown", handlePointerDown);
		document.addEventListener("keydown", handleKeyDown);
		return () => {
			document.removeEventListener("pointerdown", handlePointerDown);
			document.removeEventListener("keydown", handleKeyDown);
		};
	}, [isOpen]);

	if (!items) return <div>Loading...</div>;
	if (items.length === 0) {
		return (
			<div className="text-xs text-muted-foreground">No chat sessions</div>
		);
	}

	const matchedItem =
		value !== undefined && value !== ""
			? items.find((item) => String(item.value) === String(value))
			: undefined;
	const displayName = matchedItem
		? (matchedItem.name ?? "untitled")
		: selectedItemName;

	const handleSelect = (item: HoverSelectItem) => {
		setSelectedItemName(item.name ?? "untitled");
		setIsOpen(false);
		action(item.value);
	};

	return (
		<div
			ref={containerRef}
			className="dropdown-container"
			onPointerEnter={(e) => {
				if (e.pointerType === "mouse") setIsOpen(true);
			}}
			onPointerLeave={(e) => {
				if (e.pointerType === "mouse") setIsOpen(false);
			}}
		>
			<button
				ref={triggerRef}
				type="button"
				className="dropdown-trigger"
				aria-haspopup="listbox"
				aria-expanded={isOpen}
				aria-controls={listboxId}
				onClick={() => setIsOpen((prev) => !prev)}
			>
				<span className="truncate">{displayName}</span>
				<span className="arrow" aria-hidden="true">
					▼
				</span>
			</button>

			{isOpen && (
				<div id={listboxId} role="listbox" className="dropdown-menu">
					{items.map((item, index) => {
						const isSelected =
							value !== undefined && String(item.value) === String(value);
						return (
							<div
								key={String(item.value ?? index)}
								role="option"
								aria-selected={isSelected}
								tabIndex={0}
								className="dropdown-item"
								onClick={() => handleSelect(item)}
								onKeyDown={(e) => {
									if (e.key === "Enter" || e.key === " ") {
										e.preventDefault();
										handleSelect(item);
									}
								}}
							>
								{item.name ?? "untitled"}
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}
