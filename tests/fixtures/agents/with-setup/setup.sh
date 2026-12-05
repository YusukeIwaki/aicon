#!/bin/sh
set -eu
mkdir -p bin
cat > bin/mytool <<'EOF'
#!/bin/sh
echo mytool-ok
EOF
chmod +x bin/mytool
