Pod::Spec.new do |s|
  s.name           = 'MomoFilePreviewNative'
  s.version        = '1.0.0'
  s.summary        = 'In-app QuickLook preview and open-in-another-app menu for downloaded files.'
  s.description    = 'Presents QLPreviewController for previewable files, falls back to ' \
                     'UIDocumentInteractionController open-in menu for unsupported formats, and ' \
                     'validates local file existence plus UIScene presenter readiness so system ' \
                     'sheets never fail silently.'
  s.author         = 'oort'
  s.homepage       = 'https://oor7.com'
  s.license        = { :type => 'Apache-2.0', :text => 'See LICENSE at the repository root.' }
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'QuickLook', 'UIKit'

  s.source_files = '**/*.{h,m,mm,swift}'
end
