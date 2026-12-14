import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * A chat message rendered as GitHub-flavored markdown with the shadcn
 * typeset styles, like the web chat (without code highlighting: the
 * recording chat rarely shows code). Links open in a new tab.
 *
 * @param props.text Markdown source.
 * @returns The rendered markdown.
 */
export function Markdown({ text }: { readonly text: string }) {
    return (
        <div className="typeset typeset-docs text-sm">
            <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                    a: ({ node: _node, ...props }) => (
                        <a {...props} target="_blank" rel="noreferrer noopener" />
                    ),
                }}
            >
                {text}
            </ReactMarkdown>
        </div>
    );
}
