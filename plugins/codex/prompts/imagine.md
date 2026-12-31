Generate the image that the user asked for with the built-in image generation tool (`image_gen.imagegen`).

<request>
{{USER_REQUEST}}
</request>

{{ASPECT_INSTRUCTION}}
{{REFERENCE_INSTRUCTION}}

Call the tool once, unless the request asks for several images. Keep the user's own words in the tool prompt. Do not draw the image in any other way, such as SVG, HTML, or a script.

Do not read, create, or change files in the repository, and do not copy or move the generated file. The client saves it into the workspace.

If the tool is not available or refuses, say so with its exact reason and stop. After the tool finishes, answer with one short sentence.
