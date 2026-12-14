import { Maximize2, Minimize2 } from "lucide-react";
import { useEffect } from "react";

/**
 * The live view. Hovering shows a zoom button; zoomed, the view fills the
 * whole window (Escape or a click closes it).
 *
 * @param props.frame Object URL of the latest frame.
 * @param props.finished Whether the browser is gone.
 * @param props.waitingText Placeholder while no frame has arrived.
 * @param props.isZoomed Whether the view fills the window.
 * @param props.onZoom Toggle the zoom.
 * @param props.height Fixed height in px (the frame is fitted inside);
 *   without it the view takes the full width at the frame's aspect ratio.
 */
export function Screencast({
    frame,
    finished,
    isZoomed,
    onZoom,
    waitingText = "Waiting for the browser…",
    height,
}: {
    readonly frame: string | null;
    readonly finished: boolean;
    readonly waitingText?: string;
    readonly isZoomed: boolean;
    readonly onZoom: (isZoomed: boolean) => void;
    readonly height?: number;
}) {
    const box = height === undefined ? "aspect-[16/10]" : "mx-auto h-full max-w-full";
    // With a fixed height the box is as wide as a 16:10 frame of that height, so a
    // capped or shrunk view gets no empty bars beside the picture.
    const boxStyle = height === undefined ? undefined : { width: height * (16 / 10) };
    useEffect(() => {
        if (!isZoomed) {
            return;
        }
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                onZoom(false);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [isZoomed, onZoom]);

    if (!frame) {
        return (
            <div
                className={`flex ${box} items-center justify-center rounded-xl border bg-muted text-sm text-muted-foreground`}
                style={boxStyle}
            >
                {finished ? "Browser closed" : waitingText}
            </div>
        );
    }
    if (isZoomed) {
        return (
            <>
                <div
                    className={`flex ${box} items-center justify-center rounded-xl border bg-muted text-sm text-muted-foreground`}
                    style={boxStyle}
                >
                    Zoomed view open
                </div>
                <button
                    type="button"
                    aria-label="Close zoomed view"
                    className="fixed inset-0 z-[100] flex cursor-zoom-out items-center justify-center bg-black/90 p-2"
                    onClick={() => onZoom(false)}
                >
                    <img
                        src={frame}
                        alt="Live view of the browser, zoomed"
                        className="max-h-full max-w-full object-contain"
                    />
                    <span className="absolute top-3 right-3 rounded-md bg-black/60 p-2 text-white">
                        <Minimize2 className="size-5" />
                    </span>
                </button>
            </>
        );
    }
    return (
        <button
            type="button"
            aria-label="Zoom the live view"
            className={`group relative cursor-zoom-in overflow-hidden rounded-xl border bg-muted ${height === undefined ? "w-full" : box}`}
            style={boxStyle}
            onClick={() => onZoom(true)}
        >
            <img
                src={frame}
                alt="Live view of the browser"
                className={
                    height === undefined
                        ? "block h-auto w-full"
                        : "block h-full w-full object-contain"
                }
            />
            <span className="absolute top-3 right-3 rounded-md bg-black/60 p-2 text-white opacity-0 transition-opacity group-hover:opacity-100">
                <Maximize2 className="size-5" />
            </span>
        </button>
    );
}
