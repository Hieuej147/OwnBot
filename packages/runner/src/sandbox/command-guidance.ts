/** What a bot should know about its computer before it runs commands there. */
export const COMPUTER_COMMAND_GUIDANCE = [
  "Package installs persist in /workspace. Use a Python venv or uv per project. pip and npm work without root; apt is unavailable.",
  "If a package registry is blocked with Web access off, ask the person to turn on Web access for this bot instead of retrying.",
  "The computer includes LibreOffice Writer, Calc and Impress, Mousepad, Tesseract (including Vietnamese) and FFmpeg.",
  "To check a document, make a unique profile with mktemp -d /workspace/.soffice.XXXXXX and run soffice -env:UserInstallation=file://$profile --headless --convert-to pdf --outdir /workspace input.docx. Use pdftoppm -png to render the PDF, inspect every page image, fix layout issues, and deliver the checked document.",
].join(" ");
