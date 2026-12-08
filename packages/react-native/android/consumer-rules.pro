# ionblink-react-native: at masking level `off` the replay reads the text of React Native's PreparedLayoutTextView
# (internal to React Native) by reflection, to mask text that reads as a secret. Keep its name and getText() through
# R8 in apps that minify.
-keep class com.facebook.react.views.text.PreparedLayoutTextView {
    public java.lang.CharSequence getText();
}
